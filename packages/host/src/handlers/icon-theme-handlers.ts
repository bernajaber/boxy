import {
  type FSWatcher,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  watch,
  writeFileSync,
} from 'node:fs';
import {extname, isAbsolute, join, posix, relative, resolve} from 'node:path';

import {loopHome} from '@n8n-werk/mcp';
import type {UserIconTheme} from '@n8n-werk/protocol/host-api/ipc';

import type {AppContext} from '../app-context';
import type {Handlers} from '../dispatcher';
import {requireDesktop} from '../env';

type IconThemeDeps = Pick<AppContext, 'env' | 'events'>;

const MAX_PACKS = 32;
const MAX_FILE_BYTES = 64 * 1024;
const MAX_PACK_BYTES = 1024 * 1024;
const MAX_TOTAL_BYTES = 4 * 1024 * 1024;
const MAX_ASSETS_PER_PACK = 512;
const MAX_MAPPINGS_PER_PACK = 2048;

const README = `# File icon themes

Drop one folder per icon pack here, then pick it in **Settings → Editor → Appearance → File icon theme**.

Each pack needs a \`theme.json\` at its root (or at \`icons/theme.json\`) and static SVG files:

\`\`\`json
{
  "schemaVersion": 1,
  "name": "Example",
  "icons": {
    "file": "icons/file.svg",
    "folder": "icons/folder.svg",
    "folder-open": "icons/folder-open.svg"
  },
  "fileNames": {
    "package.json": "icons/node.svg"
  },
  "fileExtensions": {
    "ts": "icons/typescript.svg",
    "spec.ts": "icons/test.svg"
  }
}
\`\`\`
`;

const iconThemesDir = (
  env?: Pick<AppContext['env'], 'cloudOnly' | 'dataDir'>,
) =>
  env?.cloudOnly
    ? join(env.dataDir, 'icon-themes')
    : join(loopHome(), 'icon-themes');

const readable = (id: string) => {
  const words = id.replace(/[-_]+/g, ' ').trim();

  return words.charAt(0).toUpperCase() + words.slice(1);
};

/** Rejects executable, external-resource, or malformed SVG content before turning it into a data URI. */
export function isSafeSvg(source: string): boolean {
  const trimmed = source.trim();
  if (!/<svg\b/i.test(trimmed) || !/<\/svg\s*>/i.test(trimmed)) return false;
  if (
    /<\s*(script|foreignobject|iframe|object|embed|audio|video|image|use)\b/i.test(
      trimmed,
    )
  )
    return false;
  if (/<!\s*entity\b/i.test(trimmed)) return false;
  if (/\bon[a-z]+\s*=/i.test(trimmed)) return false;
  if (/\bjavascript\s*:/i.test(trimmed)) return false;
  if (
    /\b(?:xlink:)?href\s*=\s*['"]\s*(?:https?:|\/\/|file:|data:|javascript:)/i.test(
      trimmed,
    )
  )
    return false;

  return true;
}

function normalizeAssetPath(raw: string): string | null {
  if (!raw || raw.includes('\0') || raw.includes('\\')) return null;
  if (/^[a-z][\w+.-]*:/i.test(raw)) return null;
  const cleaned = posix.normalize(raw.replace(/^\/+/, ''));
  if (!cleaned || cleaned === '.' || cleaned.startsWith('..')) return null;
  if (extname(cleaned).toLowerCase() !== '.svg') return null;

  return cleaned;
}

interface RawManifest {
  schemaVersion?: unknown;
  name?: unknown;
  icons?: unknown;
  fileNames?: unknown;
  fileExtensions?: unknown;
}

function asStringMap(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const out: Record<string, string> = {};

  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v === 'string' && k.trim()) out[k] = v;
  }

  return out;
}

function readPack(
  folder: string,
  id: string,
  budget: {remaining: number},
): UserIconTheme | null {
  const manifestPath = existsSync(join(folder, 'theme.json'))
    ? join(folder, 'theme.json')
    : existsSync(join(folder, 'icons', 'theme.json'))
      ? join(folder, 'icons', 'theme.json')
      : null;

  if (!manifestPath) return null;

  let raw: RawManifest;

  try {
    if (statSync(manifestPath).size > MAX_FILE_BYTES) return null;
    raw = JSON.parse(readFileSync(manifestPath, 'utf8')) as RawManifest;
  } catch {
    return null;
  }

  if (!raw || typeof raw !== 'object' || raw.schemaVersion !== 1) return null;

  const iconsMap = asStringMap(raw.icons);
  if (!iconsMap.file) return null;

  const assets: Record<string, string> = {};
  let packBytes = 0;

  const loadAsset = (ref: string): string | null => {
    const key = normalizeAssetPath(ref);
    if (!key) return null;
    if (key in assets) return key;
    if (Object.keys(assets).length >= MAX_ASSETS_PER_PACK) return null;

    const abs = resolve(folder, key);
    const rel = relative(folder, abs);
    if (rel.startsWith('..') || isAbsolute(rel)) return null;

    try {
      const size = statSync(abs).size;
      if (
        size === 0 ||
        size > MAX_FILE_BYTES ||
        packBytes + size > MAX_PACK_BYTES ||
        size > budget.remaining
      )
        return null;

      const content = readFileSync(abs, 'utf8');
      if (!isSafeSvg(content)) return null;

      packBytes += size;
      budget.remaining -= size;
      assets[key] =
        `data:image/svg+xml;base64,${Buffer.from(content, 'utf8').toString('base64')}`;

      return key;
    } catch {
      return null;
    }
  };

  const fileIcon = loadAsset(iconsMap.file);
  if (!fileIcon) return null;

  const folderIcon = iconsMap.folder ? loadAsset(iconsMap.folder) : null;
  const folderOpenIcon = iconsMap['folder-open']
    ? loadAsset(iconsMap['folder-open'])
    : null;

  const fileNames: Record<string, string> = {};
  const fileExtensions: Record<string, string> = {};
  let mappingCount = 0;

  for (const [k, v] of Object.entries(asStringMap(raw.fileNames))) {
    if (mappingCount >= MAX_MAPPINGS_PER_PACK) break;
    const normalizedKey = k.trim().toLowerCase();
    if (!normalizedKey) continue;
    const assetKey = loadAsset(v);

    if (assetKey) {
      fileNames[normalizedKey] = assetKey;
      mappingCount++;
    }
  }

  for (const [k, v] of Object.entries(asStringMap(raw.fileExtensions))) {
    if (mappingCount >= MAX_MAPPINGS_PER_PACK) break;
    const normalizedKey = k.trim().toLowerCase().replace(/^\.+/, '');
    if (!normalizedKey) continue;
    const assetKey = loadAsset(v);

    if (assetKey) {
      fileExtensions[normalizedKey] = assetKey;
      mappingCount++;
    }
  }

  const name =
    typeof raw.name === 'string' && raw.name.trim()
      ? raw.name.trim().slice(0, 80)
      : readable(id);

  return {
    id,
    name,
    assets,
    icons: {
      file: fileIcon,
      ...(folderIcon ? {folder: folderIcon} : {}),
      ...(folderOpenIcon ? {'folder-open': folderOpenIcon} : {}),
    },
    fileNames,
    fileExtensions,
  };
}

export function readIconThemes(dir: string = iconThemesDir()): UserIconTheme[] {
  if (!existsSync(dir)) return [];

  const entries = readdirSync(dir, {withFileTypes: true})
    .filter(
      e =>
        e.isDirectory() &&
        !e.name.startsWith('.') &&
        e.name.toLowerCase() !== 'default',
    )
    .sort((a, b) => a.name.localeCompare(b.name))
    .slice(0, MAX_PACKS);

  const packs: UserIconTheme[] = [];
  const budget = {remaining: MAX_TOTAL_BYTES};

  for (const entry of entries) {
    const pack = readPack(join(dir, entry.name), entry.name, budget);
    if (pack) packs.push(pack);
  }

  return packs.sort((a, b) => a.name.localeCompare(b.name));
}

export function iconThemeHandlers(
  ctx: IconThemeDeps,
): Pick<Handlers, 'iconThemes' | 'openIconThemes'> {
  let watcher: FSWatcher | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const watchIconThemes = (dir: string) => {
    if (watcher || !existsSync(dir)) return;

    try {
      watcher = watch(dir, {recursive: true}, () => {
        clearTimeout(timer);
        timer = setTimeout(
          () => ctx.events.push('iconThemesChanged', null),
          100,
        );
      });

      watcher.on('error', () => {
        watcher?.close();
        watcher = undefined;
      });

      watcher.unref();
    } catch {
      watcher = undefined;
    }
  };

  return {
    async iconThemes() {
      const dir = iconThemesDir(ctx.env);
      watchIconThemes(dir);

      return readIconThemes(dir);
    },
    async openIconThemes() {
      const dir = iconThemesDir(ctx.env);

      if (!existsSync(dir)) {
        mkdirSync(dir, {recursive: true});
        writeFileSync(join(dir, 'README.md'), README);
      }

      watchIconThemes(dir);
      const error = await requireDesktop(ctx.env).openPath(dir);
      if (error) throw new Error(error);
    },
  };
}
