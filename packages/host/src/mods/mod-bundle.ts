import {createHash} from 'node:crypto';
import {
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs';
import {extname, join, posix, relative, sep} from 'node:path';

import {
  MOD_BUNDLE_MAX_BYTES,
  type ModFile,
  ModId,
  ModManifest,
  type ModSettingValue,
} from '@n8n-werk/protocol/host-api/mods';
import {strFromU8, strToU8, unzipSync, zipSync} from 'fflate';
import {z} from 'zod';

const MAX_BUNDLE_MODS = 100;
const MAX_FILES_PER_MOD = 200;
const MAX_TOTAL_ENTRIES = 2_500;
const MAX_FILE_BYTES = 5 * 1024 * 1024;
const MAX_TOTAL_UNCOMPRESSED_BYTES = MOD_BUNDLE_MAX_BYTES;

const MAX_VIEW_FILES = 12;
const MAX_VIEW_FILE_BYTES = 64 * 1024;
const VIEWABLE_EXTS = new Set([
  '.json',
  '.ts',
  '.tsx',
  '.mts',
  '.js',
  '.jsx',
  '.mjs',
  '.css',
  '.html',
  '.md',
  '.txt',
]);

const SKIPPED_NAMES = new Set([
  'node_modules',
  '.git',
  '.DS_Store',
  'Thumbs.db',
]);

const BundleManifestModEntry = z.object({
  id: ModId,
  groupName: z.string().min(1).max(60).optional(),
  settings: z
    .record(
      z.string(),
      z.union([z.string().max(2000), z.number().finite(), z.boolean()]),
    )
    .optional(),
});

const BundleManifest = z.object({
  version: z.literal(1),
  exportedAt: z.string().min(1).max(64),
  mods: z.array(BundleManifestModEntry).min(1).max(MAX_BUNDLE_MODS),
});

export interface PackModEntry {
  id: string;
  folderPath: string;
  groupName: string;
  settings?: Record<string, ModSettingValue>;
}

interface ReadBundleMod {
  id: string;
  manifest: z.infer<typeof ModManifest>;
  groupName: string;
  settings?: Record<string, ModSettingValue>;
  /** Relative POSIX path -> raw file bytes (never contains "..", leading "/", dotfiles, or symlinks). */
  files: Map<string, Uint8Array>;
  /** Deterministic SHA-256 hash over sorted relative paths + bytes. */
  contentHash: string;
  /** Viewable text files for ModCodeViewer inspection. */
  viewableFiles: ModFile[];
}

export interface ReadModBundle {
  filename: string;
  exportedAt: string;
  mods: ReadBundleMod[];
}

/**
 * Normalizes a relative POSIX file path inside a mod folder and rejects anything
 * unsafe (path traversal, absolute paths, drive letters, null bytes, dotfiles, or node_modules).
 */
export function validateModRelPath(raw: string): string | null {
  if (!raw || raw.includes('\0') || raw.includes('\\')) return null;
  if (raw.startsWith('/') || raw.endsWith('/')) return null;
  const normalized = posix.normalize(raw);

  if (
    normalized === '.' ||
    normalized === '..' ||
    normalized.startsWith('../') ||
    normalized.startsWith('/') ||
    /^[a-zA-Z]:/.test(normalized)
  ) {
    return null;
  }

  const segments = normalized.split('/');

  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') return null;
    if (seg.startsWith('.') || SKIPPED_NAMES.has(seg)) return null;
  }

  return normalized;
}

/**
 * Recursively collects safe, non-symlink files inside a mod folder, excluding dotfiles,
 * node_modules, and anything resolving outside the folder root.
 */
export function collectModFiles(folderPath: string): Map<string, Uint8Array> {
  const rootReal = realpathSync(folderPath);
  const files = new Map<string, Uint8Array>();
  let totalBytes = 0;

  const walk = (dir: string) => {
    const entries = readdirSync(dir, {withFileTypes: true});
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (entry.name.startsWith('.') || SKIPPED_NAMES.has(entry.name)) continue;

      const full = join(dir, entry.name);
      const lst = lstatSync(full);
      if (lst.isSymbolicLink()) continue;

      const real = realpathSync(full);
      if (real !== rootReal && !real.startsWith(rootReal + sep)) continue;

      if (lst.isDirectory()) {
        walk(full);
        continue;
      }

      if (!lst.isFile()) continue;

      if (files.size >= MAX_FILES_PER_MOD) {
        throw new Error(
          `Mod folder has more than ${MAX_FILES_PER_MOD} files and cannot be exported.`,
        );
      }

      const st = statSync(full);

      if (st.size > MAX_FILE_BYTES) {
        throw new Error(
          `File "${entry.name}" exceeds the ${Math.round(MAX_FILE_BYTES / (1024 * 1024))} MB limit.`,
        );
      }

      totalBytes += st.size;

      if (totalBytes > MAX_TOTAL_UNCOMPRESSED_BYTES) {
        throw new Error('Selected mods exceed the 25 MB export size limit.');
      }

      const rel = relative(rootReal, real).split(sep).join('/');
      const safeRel = validateModRelPath(rel);
      if (!safeRel) continue;

      files.set(safeRel, new Uint8Array(readFileSync(full)));
    }
  };

  walk(rootReal);

  return files;
}

/** Computes a deterministic SHA-256 content hash over a mod's sorted relative paths and file bytes. */
export function hashModFiles(files: ReadonlyMap<string, Uint8Array>): string {
  const hash = createHash('sha256');
  const keys = [...files.keys()].sort();

  for (const key of keys) {
    hash.update(key);
    hash.update('\0');
    const bytes = files.get(key)!;
    hash.update(String(bytes.byteLength));
    hash.update('\0');
    hash.update(bytes);
    hash.update('\0');
  }

  return hash.digest('hex');
}

/** Counts how many files differ (added, removed, or modified) between an incoming and existing mod. */
export function countChangedFiles(
  incoming: ReadonlyMap<string, Uint8Array>,
  existing: ReadonlyMap<string, Uint8Array>,
): number {
  const allKeys = new Set([...incoming.keys(), ...existing.keys()]);
  let changed = 0;

  for (const key of allKeys) {
    const a = incoming.get(key);
    const b = existing.get(key);

    if (!a || !b || a.byteLength !== b.byteLength) {
      changed++;
      continue;
    }

    for (let i = 0; i < a.byteLength; i++) {
      if (a[i] !== b[i]) {
        changed++;
        break;
      }
    }
  }

  return changed;
}

function buildViewableFiles(files: ReadonlyMap<string, Uint8Array>): ModFile[] {
  const keys = [...files.keys()].sort((a, b) => {
    if (a === 'mod.json') return -1;
    if (b === 'mod.json') return 1;

    return a.localeCompare(b);
  });

  const out: ModFile[] = [];

  for (const key of keys) {
    if (out.length >= MAX_VIEW_FILES) break;
    if (!VIEWABLE_EXTS.has(extname(key).toLowerCase())) continue;
    const bytes = files.get(key)!;
    if (bytes.byteLength > MAX_VIEW_FILE_BYTES) continue;
    out.push({
      name: key,
      content: strFromU8(bytes),
    });
  }

  return out;
}

/** Packs one or more mods into a `.werkmod` ZIP archive (never includes secrets or runtime storage). */
export function packModBundle(entries: readonly PackModEntry[]): Uint8Array {
  if (entries.length === 0) {
    throw new Error('Pick at least one mod to export.');
  }

  if (entries.length > MAX_BUNDLE_MODS) {
    throw new Error(`At most ${MAX_BUNDLE_MODS} mods can be exported at once.`);
  }

  const zipInput: Record<string, Uint8Array> = {};
  const manifestMods: Array<z.infer<typeof BundleManifestModEntry>> = [];
  let totalBytes = 0;
  let totalEntries = 1; // manifest.json

  for (const entry of entries) {
    if (!ModId.safeParse(entry.id).success) {
      throw new Error(`Invalid mod id "${entry.id}".`);
    }

    const files = collectModFiles(entry.folderPath);

    if (!files.has('mod.json')) {
      throw new Error(`Mod "${entry.id}" is missing mod.json.`);
    }

    const seenLower = new Set<string>();

    for (const [rel, bytes] of files) {
      const lower = rel.toLowerCase();

      if (seenLower.has(lower)) {
        throw new Error(
          `Mod "${entry.id}" has duplicate file names differing only by case ("${rel}").`,
        );
      }

      seenLower.add(lower);
      totalEntries++;

      if (totalEntries > MAX_TOTAL_ENTRIES) {
        throw new Error(
          `Selected mods exceed the ${MAX_TOTAL_ENTRIES} file export limit.`,
        );
      }

      totalBytes += bytes.byteLength;

      if (totalBytes > MAX_TOTAL_UNCOMPRESSED_BYTES) {
        throw new Error('Selected mods exceed the 25 MB export size limit.');
      }

      zipInput[`mods/${entry.id}/${rel}`] = bytes;
    }

    manifestMods.push({
      id: entry.id,
      groupName: entry.groupName,
      ...(entry.settings && Object.keys(entry.settings).length > 0
        ? {settings: entry.settings}
        : {}),
    });
  }

  const manifest = {
    version: 1 as const,
    exportedAt: new Date().toISOString(),
    mods: manifestMods,
  };

  const manifestBytes = strToU8(JSON.stringify(manifest, null, 2));

  if (manifestBytes.byteLength > MAX_FILE_BYTES) {
    throw new Error('Export manifest exceeds the 5 MB file limit.');
  }

  totalBytes += manifestBytes.byteLength;

  if (totalBytes > MAX_TOTAL_UNCOMPRESSED_BYTES) {
    throw new Error('Selected mods exceed the 25 MB export size limit.');
  }

  zipInput['manifest.json'] = manifestBytes;

  const archive = zipSync(zipInput, {level: 6});

  if (archive.byteLength > MAX_TOTAL_UNCOMPRESSED_BYTES) {
    throw new Error('Selected mods exceed the 25 MB export size limit.');
  }

  return archive;
}

/**
 * Safely inspects a `.werkmod` ZIP archive without writing to disk or executing any mod code.
 * Enforces zip-bomb limits, path traversal checks, and manifest schema validation.
 */
export function readModBundle(
  bytes: Uint8Array,
  filename: string,
): ReadModBundle {
  if (bytes.byteLength === 0) {
    throw new Error('This file is empty.');
  }

  if (bytes.byteLength > MAX_TOTAL_UNCOMPRESSED_BYTES) {
    throw new Error('This mod file is too large (25 MB maximum).');
  }

  let unzipped: Record<string, Uint8Array>;
  let entryCount = 0;
  let totalUncompressed = 0;

  try {
    unzipped = unzipSync(bytes, {
      filter(file) {
        entryCount++;

        if (entryCount > MAX_TOTAL_ENTRIES) {
          throw new Error('This mod file contains too many entries.');
        }

        if (file.originalSize > MAX_FILE_BYTES) {
          throw new Error('A file inside this archive exceeds the 5 MB limit.');
        }

        totalUncompressed += file.originalSize;

        if (totalUncompressed > MAX_TOTAL_UNCOMPRESSED_BYTES) {
          throw new Error('This mod file unpacks to more than 25 MB.');
        }

        return true;
      },
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : '';

    if (
      msg.includes('too many entries') ||
      msg.includes('5 MB limit') ||
      msg.includes('25 MB')
    ) {
      throw err;
    }

    throw new Error('This file is not a valid .werkmod archive.');
  }

  // Also verify actual decompressed sizes (defends against spoofed ZIP headers).
  let actualTotal = 0;

  for (const data of Object.values(unzipped)) {
    if (data.byteLength > MAX_FILE_BYTES) {
      throw new Error('A file inside this archive exceeds the 5 MB limit.');
    }

    actualTotal += data.byteLength;

    if (actualTotal > MAX_TOTAL_UNCOMPRESSED_BYTES) {
      throw new Error('This mod file unpacks to more than 25 MB.');
    }
  }

  const rawManifest = unzipped['manifest.json'];

  if (!rawManifest) {
    throw new Error('This .werkmod file is missing manifest.json.');
  }

  let parsedManifest: z.infer<typeof BundleManifest>;

  try {
    const json = JSON.parse(strFromU8(rawManifest));
    const check = BundleManifest.safeParse(json);

    if (!check.success) {
      throw new Error('Unsupported or invalid mod bundle manifest.');
    }

    parsedManifest = check.data;
  } catch (err) {
    throw err instanceof Error
      ? err
      : new Error('Could not read manifest.json in this .werkmod file.');
  }

  // Group files by mod ID under mods/<id>/<relPath>
  const filesByMod = new Map<string, Map<string, Uint8Array>>();
  const lowerByMod = new Map<string, Set<string>>();

  for (const [entryName, data] of Object.entries(unzipped)) {
    if (entryName === 'manifest.json' || entryName.endsWith('/')) continue;

    if (entryName.includes('\\') || entryName.includes('\0')) {
      throw new Error(`Unsafe file path in archive: "${entryName}".`);
    }

    if (!entryName.startsWith('mods/')) {
      throw new Error(`Unexpected file in archive: "${entryName}".`);
    }

    const rest = entryName.slice('mods/'.length);
    const slashIdx = rest.indexOf('/');

    if (slashIdx <= 0) {
      throw new Error(`Unexpected file in archive: "${entryName}".`);
    }

    const modId = rest.slice(0, slashIdx);
    const relRaw = rest.slice(slashIdx + 1);

    if (!ModId.safeParse(modId).success) {
      throw new Error(`Invalid mod id in archive: "${modId}".`);
    }

    const safeRel = validateModRelPath(relRaw);

    if (!safeRel) {
      throw new Error(`Unsafe file path in archive: "${entryName}".`);
    }

    let modFiles = filesByMod.get(modId);

    if (!modFiles) {
      modFiles = new Map();
      filesByMod.set(modId, modFiles);
    }

    let seenLower = lowerByMod.get(modId);

    if (!seenLower) {
      seenLower = new Set();
      lowerByMod.set(modId, seenLower);
    }

    const lower = safeRel.toLowerCase();

    if (seenLower.has(lower)) {
      throw new Error(
        `Duplicate file path in archive for mod "${modId}": "${safeRel}".`,
      );
    }

    seenLower.add(lower);

    if (modFiles.size >= MAX_FILES_PER_MOD) {
      throw new Error(
        `Mod "${modId}" has more than ${MAX_FILES_PER_MOD} files.`,
      );
    }

    modFiles.set(safeRel, data);
  }

  const mods: ReadBundleMod[] = [];
  const seenIds = new Set<string>();

  for (const entry of parsedManifest.mods) {
    if (seenIds.has(entry.id)) continue;
    seenIds.add(entry.id);

    const files = filesByMod.get(entry.id);
    const modJsonBytes = files?.get('mod.json');

    if (!files || !modJsonBytes) {
      throw new Error(`Mod "${entry.id}" in archive is missing mod.json.`);
    }

    let manifest: z.infer<typeof ModManifest>;

    try {
      const parsed = ModManifest.safeParse(JSON.parse(strFromU8(modJsonBytes)));

      if (!parsed.success) {
        throw new Error(`Mod "${entry.id}" has an invalid mod.json.`);
      }

      if (parsed.data.id !== entry.id) {
        throw new Error(
          `Mod "${entry.id}" manifest id does not match folder id.`,
        );
      }

      manifest = parsed.data;
    } catch (err) {
      throw err instanceof Error
        ? err
        : new Error(`Could not parse mod.json for "${entry.id}".`);
    }

    // Filter bundled settings to keys declared in the mod's own settings spec.
    let validSettings: Record<string, ModSettingValue> | undefined;

    if (entry.settings && manifest.settings?.length) {
      const specByKey = new Map(manifest.settings.map(s => [s.key, s]));
      const filtered: Record<string, ModSettingValue> = {};

      for (const [k, v] of Object.entries(entry.settings)) {
        const spec = specByKey.get(k);
        if (!spec) continue;

        if (
          spec.type === 'string' &&
          typeof v === 'string' &&
          v.length <= 2000
        ) {
          filtered[k] = v;
        } else if (
          spec.type === 'number' &&
          typeof v === 'number' &&
          Number.isFinite(v) &&
          (spec.min === undefined || v >= spec.min) &&
          (spec.max === undefined || v <= spec.max)
        ) {
          filtered[k] = v;
        } else if (spec.type === 'boolean' && typeof v === 'boolean') {
          filtered[k] = v;
        } else if (
          spec.type === 'select' &&
          typeof v === 'string' &&
          spec.options.some(o => o.value === v)
        ) {
          filtered[k] = v;
        }
      }

      if (Object.keys(filtered).length > 0) validSettings = filtered;
    }

    mods.push({
      id: entry.id,
      manifest,
      groupName: entry.groupName ?? manifest.group ?? 'General',
      settings: validSettings,
      files,
      contentHash: hashModFiles(files),
      viewableFiles: buildViewableFiles(files),
    });
  }

  return {
    filename,
    exportedAt: parsedManifest.exportedAt,
    mods,
  };
}

/** Sanitizes a mod or pack name into a safe cross-OS filename stem. */
export function sanitizeBundleFilename(name: string): string {
  const safe = [...name]
    .map(c => (c.charCodeAt(0) < 32 || '/\\:*?"<>|'.includes(c) ? '-' : c))
    .join('');

  return (
    safe
      .replace(/\s+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-+|-+$/g, '')
      .toLowerCase()
      .slice(0, 64) || 'mods'
  );
}
