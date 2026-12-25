import path from 'node:path';

import {z} from 'zod';

import {isToolOutput} from '../../../execution/tool-output.ts';
import {toolFromDef, fail, ok} from './define-tool.ts';
import {incompleteNote, ripgrep} from './ripgrep.ts';

const MAX_CONTEXT = 20;

export const search = toolFromDef({
  description:
    'Search file contents with a regular expression (ripgrep syntax). Returns matching lines with paths and line numbers.',
  readOnly: true,
  concurrent: true,
  schema: z.object({
    pattern: z.string(),
    path: z
      .string()
      .optional()
      .describe('File or directory to search (default: workspace root)'),
    glob: z
      .string()
      .optional()
      .describe("Only search files matching this glob, e.g. '*.ts'"),
    ignore_case: z.boolean().optional(),
    literal: z
      .boolean()
      .optional()
      .describe(
        'Treat pattern as a literal string rather than a regular expression',
      ),
    files_only: z
      .boolean()
      .optional()
      .describe('Return only matching file paths, not matching lines'),
    context: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe(`Lines before and after each match (capped at ${MAX_CONTEXT})`),
    max_results: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe(
        'Stop after this many matching lines (or files when files_only is true)',
      ),
  }),
  paths: ({path: p}) => (p ? [p] : []),
  async run(
    {
      pattern,
      path: p = '.',
      glob,
      ignore_case,
      literal,
      files_only,
      context,
      max_results: limit,
    },
    {sandbox, signal, reviewProfile},
  ) {
    const maxResults = limit ?? reviewProfile?.searchMatches;
    const clampedContext =
      context !== undefined && context > MAX_CONTEXT ? MAX_CONTEXT : context;

    const args = [
      '--no-heading',
      '--color=never',
      '--max-columns=300',
      '--max-columns-preview',
      '-g',
      '!.git',
      '--hidden',
    ];

    if (files_only) {
      args.push('-l');
    } else {
      args.push('-n', '--with-filename');

      if (clampedContext !== undefined && clampedContext > 0) {
        args.push('-C', String(clampedContext));
        // Context can itself contain path:line: references. Mark actual matches until counted.
        args.push('--field-match-separator=\\x00');
      }

      // rg caps each file. Look one match ahead to distinguish a full page from more results.
      if (maxResults !== undefined) args.push('-m', String(maxResults + 1));
    }

    if (ignore_case) args.push('-i');
    if (literal) args.push('-F');
    if (glob) args.push('-g', glob);
    const multi = sandbox.mounts.length > 1;
    let stdout = '';
    const skipped: string[] = [];
    // A saved tool output, outside the workspace, is searched where it is.
    const targets = (await isToolOutput(p, sandbox.toolOutputFiles))
      ? [{cwd: path.dirname(p), target: path.basename(p), name: ''}]
      : sandbox.locate(p).map(({mount, abs}) => ({
          cwd: mount.path,
          target: path.relative(mount.path, abs) || '.',
          name: mount.name,
        }));

    for (const {cwd, target, name} of targets) {
      let r: Awaited<ReturnType<typeof ripgrep>>;

      try {
        r = await ripgrep(sandbox, [...args, '-e', pattern, target], {
          cwd,
          signal,
        });
      } catch (err) {
        const e = err as {code?: unknown; stderr?: string};
        if (e.code === 'ENOENT') return fail('ripgrep (rg) is not installed');

        return fail(e.stderr?.trim() || String(err));
      }

      // ripgrep ran but reported a problem, such as a missing path: that's the search's result, not a failed call.
      if (r.error) return ok(`Error: ${r.error}`, r.error);

      const prefix = multi && name ? `${name}/` : '';
      for (const s of r.skipped) skipped.push(prefix + s);
      stdout +=
        multi && name
          ? r.stdout.replace(/^(?!--$)(?:\.\/)?(?=.)/gm, `${name}/`)
          : r.stdout;
    }

    const label = literal ? `"${pattern}"` : `/${pattern}/`;
    const headers = skipped.length ? [incompleteNote(skipped)] : [];
    if (!stdout)
      return ok(
        [...headers, '(no matches)'].join('\n'),
        `No matches for ${label}`,
      );

    const {text, count, truncated} = limitResults(
      stdout,
      maxResults,
      Boolean(clampedContext && clampedContext > 0 && !files_only),
    );

    const summary = files_only
      ? `Found ${count} matching file${count === 1 ? '' : 's'} for ${label}`
      : `Found ${count} match${count === 1 ? '' : 'es'} for ${label}`;

    if (context !== undefined && context > MAX_CONTEXT)
      headers.push(`[Clamped context from ${context} to ${MAX_CONTEXT}.]`);
    if (truncated)
      headers.push(
        `[Truncated at ${maxResults} ${files_only ? 'files' : 'matches'}. Narrow with path or glob, or raise max_results.]`,
      );

    // Keep notices at the top so they survive preview truncation on large outputs.
    return ok(
      headers.length ? `${headers.join('\n')}\n${text}` : text,
      summary,
    );
  },
});

function limitResults(
  stdout: string,
  maxResults: number | undefined,
  hasContext: boolean,
): {text: string; count: number; truncated: boolean} {
  const lines = stdout.split('\n');
  if (lines.at(-1) === '') lines.pop();

  if (!hasContext) {
    const nonEmpty = lines.filter(Boolean);

    if (maxResults !== undefined && nonEmpty.length > maxResults) {
      return {
        text: nonEmpty.slice(0, maxResults).join('\n'),
        count: maxResults,
        truncated: true,
      };
    }

    return {
      text: nonEmpty.join('\n'),
      count: nonEmpty.length,
      truncated: false,
    };
  }

  let matches = 0;
  const kept: string[] = [];
  let truncated = false;

  for (const line of lines) {
    const isMatch = line.includes('\0');

    if (isMatch) {
      if (maxResults !== undefined && matches >= maxResults) {
        truncated = true;
        break;
      }

      matches++;
    } else if (maxResults !== undefined && matches >= maxResults) {
      // Stop once the group after the final kept match ends.
      if (line === '--') {
        truncated = true;
        break;
      }
    }

    kept.push(isMatch ? line.replaceAll('\0', ':') : line);
  }

  return {text: kept.join('\n'), count: matches, truncated};
}
