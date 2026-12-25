import {dirname, extname, join, normalize, relative, sep} from 'node:path';

import {kitUrl} from '@n8n-werk/protocol/host-api/preview';

import {kitAsset} from './canvas-assets';
import {readPreviewFileBytes} from './preview-cas';
import {CONTENT_TYPES, isInside} from './preview-files';

/** Where an installed app ships the kit's files (see apps/desktop/src/main/preview-scheme.ts); a dev build has none. */
const defaultKitDir = (): string | undefined => {
  // Set by Electron in an installed app, in whichever of its processes runs the host.
  const resources = (process as {resourcesPath?: string}).resourcesPath;

  return resources ? join(resources, 'kit') : undefined;
};

/** A reference that points off the page's own folder: the web, inline data, an anchor, a mail link. */
const EXTERNAL = /^(?:[a-z][a-z\d+.-]*:|\/\/|#)/i;

const KIT_REF = new RegExp(
  `${kitUrl('').replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}([\\w.-]+)`,
  'g',
);

const dataUrl = (bytes: Buffer, type: string): string =>
  `data:${type.replace(/;\s*charset=.*$/, '')};base64,${bytes.toString('base64')}`;

/**
 * A saved `show_page` page as one HTML file that works on its own, opened from disk in any browser: the design kit's
 * font and the diagram libraries the page uses, and the scripts, stylesheets, images and fonts from its own folder, all
 * written into it. `root` is the preview's folder and `file` the page in it. A built prototype's module scripts and the
 * chunks they import, now or lazily, go in too (see `inlineModules`). What can't be inlined (a web worker) is left
 * pointing where it was.
 */
export async function standalonePage(
  root: string,
  file: string,
  kitDir = defaultKitDir(),
): Promise<string> {
  const page = join(root, normalize(file));
  if (!isInside(root, page)) throw new Error("This page isn't saved on disk.");
  const pageBytes = await readPreviewFileBytes(root, file);
  if (!pageBytes) throw new Error("This page isn't saved on disk.");
  let html = pageBytes.toString('utf8');

  html = await inlineKit(html, kitDir);
  html = await inlineLocal(html, root, dirname(page));
  // Last, so the scripts' code isn't read as markup.
  html = await inlineModules(html, root, dirname(page));

  return html;
}

/**
 * The kit's files by data URL. Its scripts carry the libraries' addresses whether or not the page draws a diagram, so
 * those (megabytes each) go in only when the page's own markup looks like it uses them.
 */
async function inlineKit(html: string, kitDir?: string): Promise<string> {
  const names = new Set([...html.matchAll(KIT_REF)].map(m => m[1]!));
  if (!names.size) return html;
  // The page as written, without the kit's own script, which names every library, or stylesheets (the kit's
  // styles Mermaid's output and says so).
  const own = html
    .replaceAll(/<style\b[\s\S]*?<\/style>/gi, '')
    .replaceAll(/<script>[\s\S]*?<\/script>/g, s =>
      s.includes(kitUrl('')) ? '' : s,
    );

  const wanted = (name: string) => {
    if (name === 'mermaid.js') return /\bmermaid\b/.test(own);
    // `compare` draws the diagrams it's given, and `flowchart` is a diagram's old name.
    if (name === 'elk.js')
      return /\b(?:diagram|compare|flowchart)\s*\(/.test(own);

    return true;
  };

  const urls = new Map<string, string>();

  for (const name of names) {
    if (!wanted(name)) continue;
    const asset = await kitAsset(name, kitDir);
    if (asset) urls.set(name, dataUrl(asset.body, asset.type));
  }

  return html.replaceAll(KIT_REF, (ref, name: string) => urls.get(name) ?? ref);
}

/** The file a reference in the page names, inside the preview's folder, or null for anything else. */
function localFile(ref: string, root: string, base: string): string | null {
  const clean = ref.trim().replace(/[?#].*$/, '');
  if (!clean || EXTERNAL.test(clean)) return null;
  let path: string;

  try {
    path = decodeURIComponent(clean);
  } catch {
    return null;
  }

  const abs = path.startsWith('/')
    ? join(root, normalize(path))
    : join(base, normalize(path));

  return isInside(root, abs) ? abs : null;
}

const typeOf = (path: string): string =>
  CONTENT_TYPES[extname(path).toLowerCase()] ?? 'application/octet-stream';

async function readLocal(
  ref: string,
  root: string,
  base: string,
): Promise<{path: string; bytes: Buffer} | null> {
  const path = localFile(ref, root, base);
  if (!path) return null;
  const rel = relative(root, path);
  const bytes = await readPreviewFileBytes(root, rel);

  return bytes ? {path, bytes} : null;
}

/** Replaces each match of `re` with what `fn` resolves it to, in order. */
async function replaceAsync(
  text: string,
  re: RegExp,
  fn: (m: RegExpExecArray) => Promise<string>,
): Promise<string> {
  const parts: string[] = [];
  let last = 0;

  for (const m of text.matchAll(re)) {
    parts.push(text.slice(last, m.index), await fn(m as RegExpExecArray));
    last = m.index + m[0].length;
  }

  parts.push(text.slice(last));

  return parts.join('');
}

/** A stylesheet's own references (fonts, images) as data URLs, resolved from where the stylesheet is. */
function inlineCss(css: string, root: string, base: string): Promise<string> {
  return replaceAsync(css, /url\(\s*(['"]?)([^'")]+)\1\s*\)/g, async m => {
    const found = await readLocal(m[2]!, root, base);

    return found ? `url("${dataUrl(found.bytes, typeOf(found.path))}")` : m[0];
  });
}

const attr = (tag: string, name: string): string | undefined =>
  new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i')
    .exec(tag)
    ?.slice(1)
    .find(v => v !== undefined);

/** A module's relative imports: `from "./x.js"`, `import "./x.js"`, `import("./x.js")`. */
const IMPORT =
  /(\bfrom\s*|\bimport\s*\(\s*|\bimport\s*)(["'])(\.{1,2}\/[^"'\n]+?)\2/g;

/** String literals naming a stylesheet: a lazily loaded chunk's CSS, which Vite adds as a link when it loads it. */
const CSS_REF = /(["'`])([^"'`\n]+?\.css)\1/g;
const MODULE_TAG =
  /<script\b[^>]*\btype\s*=\s*["']?module\b[^>]*>[\s\S]*?<\/script>/gi;

interface Linked {
  key: string;
  path: string;
  code: string;
  /** It reads `import.meta.url`, so it can't be pasted into the page as it is. */
  meta: boolean;
}

/**
 * The page's module scripts with every chunk they import. A script with no imports of its own goes in the tag as it
 * is. A code-split build (shared chunks, a code viewer loaded when shown) can't be pasted in: its chunks import each
 * other by path, which means nothing once the page is one file. Each chunk instead becomes a data URL in an import map,
 * its imports renamed to the map's keys; one URL per chunk keeps one copy of each, cycles included. `import.meta.url`
 * becomes where the chunk was beside the page, so URLs built from it still parse (the files aren't there, so what they
 * load fails as a missing file would). The chunks' CSS goes in up front, so Vite has nothing left to preload.
 */
async function inlineModules(
  html: string,
  root: string,
  base: string,
): Promise<string> {
  const tags = [...html.matchAll(MODULE_TAG)].map(m => m[0]);
  if (!tags.length) return html;
  const linked = new Map<string, Linked>();
  const keyOf = (path: string) =>
    `@page/${relative(root, path).split(sep).join('/')}`;

  const readRelUtf8 = async (abs: string): Promise<string | null> => {
    const bytes = await readPreviewFileBytes(root, relative(root, abs));

    return bytes ? bytes.toString('utf8') : null;
  };

  const link = async (path: string): Promise<string> => {
    const key = keyOf(path);
    if (linked.has(key)) return key;
    const entry: Linked = {key, path, code: '', meta: false};
    linked.set(key, entry);
    const code = (await readRelUtf8(path)) ?? '';
    entry.meta = /\bimport\.meta\.url\b/.test(code);
    // Vite's preload of what a lazy chunk needs (its CSS, which is in the page now, and its imports, in the map): none.
    const where = `new URL(${JSON.stringify(`./${relative(base, path).split(sep).join('/')}`)}, document.baseURI).href`;
    entry.code = (await rewrite(code, dirname(path)))
      .replaceAll(/\b__vite__mapDeps\(\[[\d,\s]*\]\)/g, '[]')
      .replaceAll(/\bimport\.meta\.url\b/g, where);

    return key;
  };

  // Imports of the folder's own scripts, by key; anything else (a library's URL, text that only looks like an import)
  // is left as it is.
  const rewrite = (code: string, from: string) =>
    replaceAsync(code, IMPORT, async m => {
      const path = localFile(m[3]!, root, from);
      if (!path || !/\.m?js$/i.test(path)) return m[0];
      const exists = (await readRelUtf8(path)) !== null;

      return exists ? `${m[1]}${m[2]}${await link(path)}${m[2]}` : m[0];
    });

  const out: string[] = [];

  for (const tag of tags) {
    const src = attr(tag.slice(0, tag.indexOf('>') + 1), 'src');
    const path = src === undefined ? null : localFile(src, root, base);
    const found = path && (await readRelUtf8(path)) !== null;

    // An inline module's imports are the page's; one from elsewhere stays as it was.
    if (src === undefined) out.push(await rewrite(tag, base));
    else if (!path || !found) out.push(tag);
    else
      out.push(`<script type="module">import "${await link(path)}";</script>`);
  }

  let i = 0;
  html = html.replace(MODULE_TAG, () => out[i++]!);
  if (!linked.size) return html;

  // One script that imports none of the folder's and doesn't ask where it is goes in its tag as it is.
  const [only] = linked.values();
  if (linked.size === 1 && only && !only.meta)
    return html.replace(
      `<script type="module">import "${only.key}";</script>`,
      () =>
        `<script type="module">${only.code.replaceAll(/<\/script/gi, '<\\/script')}</script>`,
    );

  // Lazily loaded chunks' stylesheets, named in the chunks relative to themselves or to the page.
  const css = new Map<string, string>();

  for (const {path, code} of linked.values())
    for (const m of code.matchAll(CSS_REF))
      for (const from of [dirname(path), base, root]) {
        const file = localFile(m[2]!, root, from);
        if (!file || css.has(file)) continue;
        const text = await readRelUtf8(file);
        if (text === null) continue;
        css.set(file, await inlineCss(text, root, dirname(file)));
        break;
      }

  // Stylesheets the page links already go in where they are.
  for (const m of html.matchAll(/<link\b[^>]*>/gi)) {
    const file = localFile(attr(m[0], 'href') ?? '', root, base);
    if (file) css.delete(file);
  }

  const imports = Object.fromEntries(
    [...linked.values()].map(l => [
      l.key,
      dataUrl(Buffer.from(l.code), 'text/javascript'),
    ]),
  );

  const head = [
    ...[...css.values()].map(
      c => `<style>${c.replaceAll(/<\/style/gi, '<\\/style')}</style>`,
    ),
    `<script type="importmap">${JSON.stringify({imports})}</script>`,
  ].join('');

  // The map has to come before the first module script; the styles go with it.
  const first = html.search(MODULE_TAG);

  // The page's preloads of its chunks would fetch files that aren't there.
  return (html.slice(0, first) + head + html.slice(first)).replaceAll(
    /<link\b[^>]*\brel\s*=\s*["']?modulepreload\b[^>]*>/gi,
    '',
  );
}

async function inlineLocal(
  html: string,
  root: string,
  base: string,
): Promise<string> {
  // Stylesheets: a <style> in place of the link, with their own references inlined.
  html = await replaceAsync(html, /<link\b[^>]*>/gi, async m => {
    const tag = m[0];
    if (!/\brel\s*=\s*["']?stylesheet\b/i.test(tag)) return tag;
    const found = await readLocal(attr(tag, 'href') ?? '', root, base);
    if (!found) return tag;
    const css = await inlineCss(
      found.bytes.toString('utf8'),
      root,
      dirname(found.path),
    );

    return `<style>${css.replaceAll(/<\/style/gi, '<\\/style')}</style>`;
  });

  // Images, icons, media and any other file a tag loads.
  html = await replaceAsync(
    html,
    /(<(?:img|source|video|audio|link|input|image|use)\b[^>]*?\s(?:src|href|poster|xlink:href)\s*=\s*)(["'])([^"']*)\2/gi,
    async m => {
      const found = await readLocal(m[3]!, root, base);

      return found
        ? `${m[1]}${m[2]}${dataUrl(found.bytes, typeOf(found.path))}${m[2]}`
        : m[0];
    },
  );

  // Inline styles' own url()s.
  html = await replaceAsync(
    html,
    /(<style\b[^>]*>)([\s\S]*?)(<\/style>)/gi,
    async m => `${m[1]}${await inlineCss(m[2]!, root, base)}${m[3]}`,
  );

  // Classic scripts with a src, last so their code isn't read as markup: it goes in the tag. Modules are
  // `inlineModules`'.
  return replaceAsync(
    html,
    /<script\b([^>]*?)\ssrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))([^>]*)>\s*<\/script>/gi,
    async m => {
      if (/\btype\s*=\s*["']?module\b/i.test(m[1]! + m[5]!)) return m[0];
      const found = await readLocal(m[2] ?? m[3] ?? m[4] ?? '', root, base);
      if (!found) return m[0];
      const code = found.bytes
        .toString('utf8')
        .replaceAll(/<\/script/gi, '<\\/script');

      return `<script${m[1]}${m[5]}>${code}</script>`;
    },
  );
}
