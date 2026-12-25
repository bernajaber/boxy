import {createHash, randomUUID} from 'node:crypto';
import {realpathSync} from 'node:fs';
import {mkdir, realpath, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {clip, safeSlice} from '../shared/text.ts';

/** Where outputs too large to hand the model whole are saved, for it to page through with read_file. */
export const TOOL_OUTPUT_DIR = path.join(os.tmpdir(), 'n8n-werk-tool-output');
/** Legacy output directory from n8n Loop, still readable when resuming pre-upgrade transcripts. */
export const LEGACY_TOOL_OUTPUT_DIR = path.join(
  os.tmpdir(),
  'n8n-loop-tool-output',
);

/** Outputs up to this size go to the model whole. */
export const INLINE_CHARS = 40_000;
/** How much of a larger output the model gets, with the path of the rest. */
export const PREVIEW_CHARS = 36_000;
/** Max filename stem length (well below the 255-byte filesystem limit, even with `.txt`). */
const MAX_FILE_STEM = 80;

/**
 * Turns a tool call id into a filesystem-safe stem bounded well below 255 bytes.
 * Short ids pass through sanitized; long ids (e.g. Gemini call ids carrying thought signatures)
 * keep a readable prefix plus a SHA-256 suffix so distinct calls never collide or hit ENAMETOOLONG.
 */
function safeFileStem(id?: string): string {
  const source = id || randomUUID();
  const sanitized = source.replace(/[^A-Za-z0-9_-]/g, '_');
  if (sanitized.length <= MAX_FILE_STEM) return sanitized;
  const hash = createHash('sha256').update(source).digest('hex').slice(0, 16);

  return `${sanitized.slice(0, 48)}_${hash}`;
}

const TOOL_OUTPUT_REAL_DIR = (() => {
  try {
    return path.join(realpathSync(os.tmpdir()), 'n8n-werk-tool-output');
  } catch {
    return path.resolve(TOOL_OUTPUT_DIR);
  }
})();

const LEGACY_TOOL_OUTPUT_REAL_DIR = (() => {
  try {
    return path.join(realpathSync(os.tmpdir()), 'n8n-loop-tool-output');
  } catch {
    return path.resolve(LEGACY_TOOL_OUTPUT_DIR);
  }
})();

export interface SpillOptions {
  /** Register the file only after a successful, exclusive write. */
  toolOutputFiles?: Set<string>;
  /** Names the file; a random id by default. */
  id?: string;
  /**
   * Which part the model sees: the start (the default, for results and listings), or the start and end, for a
   * command's output, whose end (the summary, the failure) usually matters most.
   */
  preview?: 'start' | 'ends';
  /** Spill even when it's small enough to go whole, e.g. because the caller had to cut it short. */
  force?: boolean;
  /** Override the inline threshold (defaults to `INLINE_CHARS`). */
  maxChars?: number;
  /** Formats follow-up hints with script-mode helpers (`fs.read` / `fs.search` / `sh`) when true. */
  scriptMode?: boolean;
}

/**
 * An output as the model should get it: whole when it's small enough, else part of it and the path of a file holding
 * all of it. JSON is saved pretty-printed, so read_file can page through it by line rather than one huge line.
 */
export async function spillLargeOutput(
  output: string,
  opts: SpillOptions | string = {},
): Promise<string> {
  const {
    id,
    toolOutputFiles,
    preview = 'start',
    force = false,
    maxChars = INLINE_CHARS,
    scriptMode = false,
  } = typeof opts === 'string' ? {id: opts} : opts;

  if (output.length <= maxChars && !force) {
    const trimmed = output.trim();

    if (
      (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
      (trimmed.startsWith('[') && trimmed.endsWith(']'))
    ) {
      try {
        const minified = JSON.stringify(JSON.parse(trimmed));
        if (minified.length < output.length) return minified;
      } catch {
        // Not valid JSON; keep original.
      }
    }

    return output;
  }

  const text = prettyJson(output) ?? output;
  const name = `${safeFileStem(id)}.txt`;
  const file = path.join(TOOL_OUTPUT_DIR, name);

  try {
    await mkdir(TOOL_OUTPUT_DIR, {recursive: true});
    await writeFile(file, text, {
      flag: toolOutputFiles || !id ? 'wx' : 'w',
      mode: 0o600,
    });

    toolOutputFiles?.add(file);
  } catch {
    return clip(output, maxChars);
  }

  const lines = text.split('\n').length;
  const where = scriptMode
    ? `All of it is saved at ${file}: page through it with fs.read(path, {offset, limit}) or search it with fs.search, ` +
      'rather than running it again. If you inspect it with jq or rg via sh(), pass the file path inline without shell variables or redirects.'
    : `All of it is saved at ${file}: page through it with read_file (offset/limit) or search it with the search ` +
      'tool, rather than running it again. If you inspect it with jq or rg via run_command, pass the file path inline without shell variables or redirects.';

  if (text.length <= PREVIEW_CHARS) return `${text}\n\n[${where}]`;

  if (preview === 'ends') {
    const head = safeSlice(text, 0, PREVIEW_CHARS / 4);
    const tail = safeSlice(text, -(PREVIEW_CHARS * 3) / 4);
    const omitted = text.length - head.length - tail.length;

    return [
      head,
      `\n[... ${omitted} characters omitted. The output is ${text.length} characters (${lines} lines); its start and end are shown. ${where}]\n`,
      tail,
    ].join('\n');
  }

  return [
    clip(text, PREVIEW_CHARS),
    '',
    `[The output is ${text.length} characters (${lines} lines); the start is above. ${where}]`,
  ].join('\n');
}

/**
 * Fast lexical check for whether `p` is under `TOOL_OUTPUT_DIR`, without filesystem I/O. Used for concurrency
 * scheduling; `isToolOutput` still verifies the real path before allowing access so symlink traversal stays blocked.
 */
export function isLexicalToolOutput(p: string): boolean {
  if (!path.isAbsolute(p)) return false;
  const normalized = path.resolve(p);
  const dirs = [
    path.resolve(TOOL_OUTPUT_DIR),
    TOOL_OUTPUT_REAL_DIR,
    path.resolve(LEGACY_TOOL_OUTPUT_DIR),
    LEGACY_TOOL_OUTPUT_REAL_DIR,
  ];

  return dirs.some(
    dir => normalized === dir || normalized.startsWith(dir + path.sep),
  );
}

/** Whether `p` is a file `spillLargeOutput` saved, which read_file may read though it's outside the workspace. */
export async function isToolOutput(
  p: string,
  files?: ReadonlySet<string>,
): Promise<boolean> {
  if (!path.isAbsolute(p)) return false;

  try {
    const file = await realpath(p);
    if (files)
      return (
        files.has(p) &&
        file === path.join(TOOL_OUTPUT_REAL_DIR, path.basename(p))
      );
    const dirs = await Promise.all([
      realpath(TOOL_OUTPUT_DIR).catch(() => null),
      realpath(LEGACY_TOOL_OUTPUT_DIR).catch(() => null),
    ]);

    return dirs.some(dir => dir !== null && file.startsWith(dir + path.sep));
  } catch {
    return false;
  }
}

function prettyJson(text: string): string | undefined {
  const start = text.trimStart()[0];
  if (start !== '{' && start !== '[') return undefined;

  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return undefined;
  }
}
