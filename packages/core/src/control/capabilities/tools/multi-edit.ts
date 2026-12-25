import {z} from 'zod';

import {withFileLock} from '../../../execution/file-lock.ts';
import {decideWrite} from '../../policy/approval-policy.ts';
import {clip, toolFromDef, fail, ok} from './define-tool.ts';
import {
  formatMatchLines,
  matchLineNumbers,
  nearestLineHint,
} from './edit-diagnostics.ts';
import {readForEdit} from './read-for-edit.ts';

const Edit = z.object({
  old_string: z.string().min(1),
  new_string: z.string(),
  replace_all: z.boolean().optional(),
});

export type Edit = z.infer<typeof Edit>;

/**
 * Applies the edits in order, each to the text the one before left. Returns the new text and how many replacements
 * were made, or what is wrong with the first edit that can't be applied; nothing is half done.
 */
export function applyEdits(
  text: string,
  edits: readonly Edit[],
): {ok: true; text: string; replacements: number} | {ok: false; error: string} {
  let current = text;
  let replacements = 0;

  for (const [i, edit] of edits.entries()) {
    const label = `Edit ${i + 1} of ${edits.length}`;

    if (edit.old_string === edit.new_string) {
      return {
        ok: false,
        error: `${label}: old_string and new_string are identical. Nothing was changed.`,
      };
    }

    const count = current.split(edit.old_string).length - 1;

    if (count === 0) {
      const hint = nearestLineHint(current, edit.old_string);

      return {
        ok: false,
        error: `${label}: old_string not found.${hint ? ` ${hint}` : ''} Nothing was changed. Read the file again; later edits match the text left by earlier ones.`,
      };
    }

    if (count > 1 && !edit.replace_all) {
      const where = formatMatchLines(
        matchLineNumbers(current, edit.old_string),
      );

      return {
        ok: false,
        error: `${label}: old_string matches ${count} times${where ? ` (${where})` : ''}. Nothing was changed. Include more context or set replace_all.`,
      };
    }

    current = edit.replace_all
      ? current.split(edit.old_string).join(edit.new_string)
      : current.replace(edit.old_string, () => edit.new_string);

    replacements += count;
  }

  return {ok: true, text: current, replacements};
}

export const multiEdit = toolFromDef({
  description:
    'Make several exact-string replacements in one file in a single call. The edits are applied in order, each to ' +
    'the result of the one before, and the file is only written if all of them apply. Each old_string must match ' +
    'exactly, including whitespace, and be unique unless its replace_all is true. Read the file first. ' +
    'Prefer this over repeated edit_file calls on the same file.',
  concurrent: (_input, {policy}) => decideWrite(policy) === 'allow',
  writes: true,
  schema: z.object({
    path: z.string(),
    edits: z.array(Edit).min(1).max(100),
  }),
  async approval(input, {policy}) {
    return {
      decision: decideWrite(policy),
      action: {
        kind: 'write',
        path: input.path,
        preview: multiPreview(input.edits),
      },
    };
  },
  files: ({path}) => [path],
  async run({path: p, edits}, {sandbox, signal}) {
    return withFileLock(sandbox.resolve(p), signal, async () => {
      const text = await readForEdit(sandbox, p);
      const result = applyEdits(text, edits);
      if (!result.ok) return fail(`${p}: ${result.error}`);
      await sandbox.writeFile(p, result.text);
      const n = edits.length;

      return ok(
        `Edited ${p} (${n} edit${n > 1 ? 's' : ''}, ${result.replacements} replacement${result.replacements > 1 ? 's' : ''}).`,
        `Edited ${p}`,
      );
    });
  },
});

function multiPreview(edits: readonly Edit[]): string {
  const fmt = (s: string, sign: string) =>
    clip(s, 600)
      .split('\n')
      .map(l => `${sign} ${l}`)
      .join('\n');

  return clip(
    edits
      .map(e => `${fmt(e.old_string, '-')}\n${fmt(e.new_string, '+')}`)
      .join('\n···\n'),
    3000,
  );
}
