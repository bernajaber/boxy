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

export const editFile = toolFromDef({
  description:
    'Replace an exact string in a file. old_string must match the file exactly, including whitespace, ' +
    'and must be unique unless replace_all is true. Read the file first.',
  concurrent: (_input, {policy}) => decideWrite(policy) === 'allow',
  writes: true,
  schema: z.object({
    path: z.string(),
    old_string: z.string().min(1),
    new_string: z.string(),
    replace_all: z.boolean().optional(),
  }),
  async approval(input, {policy}) {
    return {
      decision: decideWrite(policy),
      action: {
        kind: 'write',
        path: input.path,
        preview: editPreview(input.old_string, input.new_string),
      },
    };
  },
  files: ({path}) => [path],
  async run({path: p, old_string, new_string, replace_all}, {sandbox, signal}) {
    if (old_string === new_string) {
      return fail(
        `old_string and new_string are identical; nothing changed in ${p}. Change new_string or move on.`,
      );
    }

    return withFileLock(sandbox.resolve(p), signal, async () => {
      const text = await readForEdit(sandbox, p);
      const count = text.split(old_string).length - 1;

      if (count === 0) {
        const hint = nearestLineHint(text, old_string);

        return fail(
          `old_string not found in ${p}.${hint ? ` ${hint}` : ''} Read the file again and match it exactly.`,
        );
      }

      if (count > 1 && !replace_all) {
        const where = formatMatchLines(matchLineNumbers(text, old_string));

        return fail(
          `old_string matches ${count} times in ${p}${where ? ` (${where})` : ''}. Include more context or set replace_all.`,
        );
      }

      const updated = replace_all
        ? text.split(old_string).join(new_string)
        : text.replace(old_string, () => new_string);

      await sandbox.writeFile(p, updated);

      return ok(
        `Edited ${p} (${count} replacement${count > 1 ? 's' : ''}).`,
        `Edited ${p}`,
      );
    });
  },
});

function editPreview(oldStr: string, newStr: string): string {
  const fmt = (s: string, sign: string) =>
    clip(s, 1200)
      .split('\n')
      .map(l => `${sign} ${l}`)
      .join('\n');

  return `${fmt(oldStr, '-')}\n${fmt(newStr, '+')}`;
}
