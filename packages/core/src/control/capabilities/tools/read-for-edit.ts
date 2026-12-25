import {isUtf8} from 'node:buffer';

import type {Sandbox} from '../../../execution/sandbox.ts';

/**
 * The text of a file whose edited text is then written back whole. One that isn't UTF-8 is refused: decoding it loses
 * every character that isn't ASCII, also those the edit doesn't touch.
 */
export async function readForEdit(
  sandbox: Sandbox,
  p: string,
): Promise<string> {
  if (!sandbox.readBytes) return sandbox.readFile(p);
  const bytes = await sandbox.readBytes(p);

  if (!isUtf8(bytes))
    throw new Error(
      `${p} isn't UTF-8, so editing or rewriting it with the file tools would damage its other characters. Nothing was changed. Change it with a command that keeps its encoding, e.g. perl, or iconv to UTF-8 and back.`,
    );

  return Buffer.from(bytes).toString('utf8');
}
