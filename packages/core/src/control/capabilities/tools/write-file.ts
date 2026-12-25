import {z} from 'zod';

import {withFileLock} from '../../../execution/file-lock.ts';
import {decideWrite} from '../../policy/approval-policy.ts';
import {clip, toolFromDef, ok} from './define-tool.ts';

export const writeFile = toolFromDef({
  description:
    'Create a file or overwrite it entirely. Prefer edit_file for changes to existing files.',
  concurrent: (_input, {policy}) => decideWrite(policy) === 'allow',
  writes: true,
  schema: z.object({path: z.string(), content: z.string()}),
  async approval(input, {policy, workspace}) {
    const exists =
      (await workspace.stat(workspace.resolve(input.path))) !== undefined;

    const preview = `${exists ? 'Overwrite' : 'Create'} (${input.content.split('\n').length} lines)\n\n${clip(input.content, 1500)}`;

    return {
      decision: decideWrite(policy),
      action: {kind: 'write', path: input.path, preview},
    };
  },
  files: ({path}) => [path],
  async run({path: p, content}, {sandbox, signal}) {
    await withFileLock(sandbox.resolve(p), signal, () =>
      sandbox.writeFile(p, content),
    );

    return ok(`Wrote ${p}.`, `Wrote ${p}`);
  },
});
