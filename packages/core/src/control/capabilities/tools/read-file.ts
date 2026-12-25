import {z} from 'zod';

import {withFileLock} from '../../../execution/file-lock.ts';
import type {Sandbox} from '../../../execution/sandbox.ts';
import {INLINE_CHARS, isToolOutput} from '../../../execution/tool-output.ts';
import {
  formatBytes,
  imageType,
  looksBinary,
  looksBinaryText,
} from '../../../shared/file-kind.ts';
import {safeSlice} from '../../../shared/text.ts';
import {toolFromDef, fail, ok, type ToolResult} from './define-tool.ts';

const MAX_READ_LINES = 2000;
const MAX_LINE_CHARS = 2000;
// Leave room for numbering and the continuation note, even for a long line in a saved result.
const PAGE_CHARS = INLINE_CHARS - 128;
/**
 * Largest image handed to the model. Providers take about 5 MB of base64 per image, which is this many bytes; bigger
 * ones would fail the request, not just this call.
 */
const MAX_IMAGE_BYTES = 3_750_000;

export const readFile = toolFromDef({
  description:
    'Read a file from the workspace. Text comes back as lines prefixed with 1-based line numbers; use offset/limit to ' +
    'page through large files. Images (PNG, JPEG, GIF, WebP) come back as the image itself, for you to look at. ' +
    'Other binary files are refused: inspect them with run_command instead.',
  readOnly: true,
  concurrent: true,
  schema: z.object({
    path: z.string().describe('Workspace path of the file'),
    offset: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe('First line to read (1-based)'),
    limit: z.number().int().min(1).max(MAX_READ_LINES).optional(),
  }),
  files: ({path}) => [path],
  async run({path: p, offset = 1, limit}, {sandbox, signal, reviewProfile}) {
    // Large tool outputs are saved outside the workspace; their notes point here to page through them.
    const saved = await isToolOutput(p, sandbox.toolOutputFiles);
    const read = saved
      ? {text: await sandbox.readAbsolute(p)}
      : await withFileLock(sandbox.resolve(p), signal, () =>
          readWorkspaceFile(sandbox, p),
        );

    if ('result' in read) return read.result;

    return readLines(
      read.text,
      p,
      offset,
      limit ?? reviewProfile?.readLines ?? MAX_READ_LINES,
      saved ? PAGE_CHARS : MAX_LINE_CHARS,
    );
  },
});

/** A workspace file as text, or the result to give instead: the image, or why a binary file isn't read. */
async function readWorkspaceFile(
  sandbox: Sandbox,
  p: string,
): Promise<{text: string} | {result: ToolResult}> {
  if (!sandbox.readBytes) {
    const text = await sandbox.readFile(p);

    return looksBinaryText(text)
      ? {result: binary(p, Buffer.byteLength(text))}
      : {text};
  }

  const bytes = await sandbox.readBytes(p);
  const mediaType = imageType(bytes);

  if (mediaType) {
    const size = formatBytes(bytes.byteLength);

    if (bytes.byteLength > MAX_IMAGE_BYTES)
      return {
        result: fail(
          `${p} is an image of ${size}, too big to look at (the limit is ${formatBytes(MAX_IMAGE_BYTES)}). Make a smaller copy with run_command (e.g. sips -Z 1568 on macOS, or ImageMagick's magick -resize) and read that.`,
        ),
      };

    return {
      result: {
        ...ok(`${p} (${mediaType}, ${size})`, `Viewed ${p}`),
        images: [{data: bytes, mediaType}],
      },
    };
  }

  if (looksBinary(bytes)) return {result: binary(p, bytes.byteLength)};

  return {text: new TextDecoder().decode(bytes)};
}

function binary(p: string, size: number): ToolResult {
  return fail(
    `${p} is a binary file (${formatBytes(size)}), not text. Inspect it with run_command instead, e.g. file, xxd | head, or a tool for its format.`,
  );
}

/**
 * The lines asked for, numbered, stopping early so the result stays within `INLINE_CHARS`: the model is told where to
 * continue, rather than getting everything in one go.
 */
function readLines(
  text: string,
  p: string,
  offset: number,
  limit: number,
  lineChars: number,
): ToolResult {
  const all = text.split('\n');
  // A final newline terminates the last line; it doesn't warrant another page.
  if (all.at(-1) === '') all.pop();
  if (offset > all.length)
    return ok(
      all.length ? '(end of file)' : '(empty file)',
      `Read ${p} (${all.length} lines)`,
    );
  const budget = PAGE_CHARS;
  const slice = all.slice(offset - 1, offset - 1 + limit);
  const out: string[] = [];
  let size = 0;

  for (const [i, line] of slice.entries()) {
    const clipped =
      line.length > lineChars ? `${safeSlice(line, 0, lineChars)}…` : line;

    const numbered = `${offset + i}|${clipped}`;
    // Always at least one line, so paging makes progress.
    if (out.length && size + numbered.length + 1 > budget) break;
    out.push(numbered);
    size += numbered.length + 1;
  }

  const end = offset - 1 + out.length;
  const more =
    end < all.length
      ? `\n\n[${all.length - end} more lines; continue with offset=${end + 1}]`
      : '';

  return {
    ...ok(
      out.join('\n') + more || '(empty file)',
      `Read ${p} (lines ${offset}-${end} of ${all.length})`,
    ),
    ...(out.length > 0 && {
      meta: {readRange: {path: p, startLine: offset, endLine: end}},
    }),
  };
}
