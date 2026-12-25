import path from 'node:path';

import {z} from 'zod';

import type {Sandbox} from '../../../execution/sandbox.ts';
import {toolFromDef, ok} from './define-tool.ts';
import {incompleteNote, ripgrep} from './ripgrep.ts';

const DEFAULT_LIST_LIMIT = 500;
const MAX_LIST_LIMIT = 2000;
/** Safety cap for the non-rg filesystem walk fallback so huge trees don't OOM, while keeping sorting complete for normal repos. */
const MAX_WALK_ENTRIES = 50_000;
const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  '.turbo',
  '.next',
]);

export const listFiles = toolFromDef({
  description:
    "List files in the workspace, respecting .gitignore. Optionally filter with a glob like '**/*.ts', and paginate with offset/limit.",
  readOnly: true,
  concurrent: true,
  schema: z.object({
    path: z
      .string()
      .optional()
      .describe('Directory in the workspace (default: the workspace root)'),
    glob: z.string().optional(),
    offset: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe('Number of entries to skip (0-based, default: 0)'),
    limit: z
      .number()
      .int()
      .min(1)
      .max(MAX_LIST_LIMIT)
      .optional()
      .describe(
        `Maximum number of entries to return (default: ${DEFAULT_LIST_LIMIT})`,
      ),
  }),
  paths: ({path: dir}) => (dir ? [dir] : []),
  async run(
    {path: dir = '.', glob, offset = 0, limit = DEFAULT_LIST_LIMIT},
    {sandbox, signal},
  ) {
    const {files, skipped} = await listAll(sandbox, dir, glob, signal);
    // At the top, so it survives preview truncation on large outputs.
    const note = skipped.length ? `${incompleteNote(skipped)}\n` : '';
    const total = files.length;
    if (total === 0) return ok(`${note}(no files)`, `Listed 0 files in ${dir}`);

    const shown = files.slice(offset, offset + limit);

    if (shown.length === 0) {
      return ok(
        `${note}(no files at offset ${offset}; ${total} total files)`,
        `Listed 0 of ${total} files in ${dir}`,
      );
    }

    const end = offset + shown.length;
    const remaining = total - end;
    const footer =
      remaining > 0
        ? `\n\n[Showing ${offset + 1}-${end} of ${total} files (${remaining} more). Pass offset=${end} to continue, or filter with path/glob.]`
        : offset > 0
          ? `\n\n[Showing ${offset + 1}-${end} of ${total} files.]`
          : '';

    return ok(
      note + shown.join('\n') + footer,
      `Listed ${total} files in ${dir}`,
    );
  },
});

interface Listing {
  files: string[];
  /** What is missing from `files`, and why. */
  skipped: string[];
}

/** Every file under a workspace folder, by its path from that folder. */
export async function listAll(
  sandbox: Sandbox,
  dir: string,
  glob: string | undefined,
  signal: AbortSignal,
): Promise<Listing> {
  const locations = sandbox.locate(dir);
  const all: Listing = {files: [], skipped: []};

  for (const {mount, abs} of locations) {
    const prefix = locations.length > 1 ? `${mount.name}/` : '';
    const found = await filesIn(sandbox, abs, glob, signal);
    for (const f of found.files) all.files.push(prefix + f);
    for (const s of found.skipped) all.skipped.push(prefix + s);
  }

  return all;
}

async function filesIn(
  sandbox: Sandbox,
  dir: string,
  glob: string | undefined,
  signal: AbortSignal,
): Promise<Listing> {
  const args = [
    '--files',
    '--hidden',
    '-g',
    '!.git',
    ...(glob ? ['-g', glob] : []),
  ];

  let r: Awaited<ReturnType<typeof ripgrep>>;

  try {
    r = await ripgrep(sandbox, args, {cwd: dir, signal});
  } catch (err) {
    if ((err as {code?: unknown}).code === 'ENOENT')
      return walk(sandbox, dir, glob);
    throw err;
  }

  if (r.error) throw new Error(r.error);

  return {
    files: r.stdout.split('\n').filter(Boolean).sort(),
    skipped: r.skipped,
  };
}

async function walk(
  sandbox: Sandbox,
  root: string,
  glob?: string,
): Promise<Listing> {
  const re = glob ? globToRegExp(glob) : null;
  const out: string[] = [];
  const skipped: string[] = [];
  let full = false;

  const visit = async (dir: string) => {
    for (const entry of await sandbox.readDir(dir)) {
      if (full) return;
      const abs = path.join(dir, entry.name);
      const rel = path.relative(root, abs).split(path.sep).join('/');

      if (entry.dir) {
        if (IGNORED_DIRS.has(entry.name)) continue;

        try {
          await visit(abs);
        } catch (err) {
          const {code} = err as {code?: unknown};
          if (code !== 'EACCES' && code !== 'EPERM') throw err;
          skipped.push(`${rel}: ${code}`);
        }
      } else if (!re || re.test(rel)) {
        if (out.length >= MAX_WALK_ENTRIES) {
          full = true;
          skipped.push(
            `... (only the first ${MAX_WALK_ENTRIES} files are listed)`,
          );

          return;
        }

        out.push(rel);
      }
    }
  };

  await visit(root);

  return {files: out.sort(), skipped};
}

function globToRegExp(glob: string): RegExp {
  const src = glob
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*\//g, '\uE000')
    .replace(/\*\*/g, '.*')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    .replace(/\uE000/g, '(?:.*/)?');

  return new RegExp(glob.includes('/') ? `^${src}$` : `(?:^|/)${src}$`);
}
