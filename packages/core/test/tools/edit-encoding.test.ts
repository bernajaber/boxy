import assert from 'node:assert/strict';
import {readFileSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';

import type {CoreEvent} from '@n8n-werk/protocol';
import {MockLanguageModelV4} from 'ai/test';

import {scriptModeProvider, Session} from '../../src/index.ts';
import {callsStep, tempSandbox, textStep} from '../helpers.ts';

const input = {path: 'f.txt', old_string: "'x'", new_string: "'y'"};
const calls: Record<string, [string, object, string]> = {
  edit_file: ['edit_file', input, 'c1'],
  multi_edit: ['multi_edit', {path: 'f.txt', edits: [input]}, 'c1'],
  'fs.edit': [
    'run_script',
    {title: 'edit', code: `return await fs.edit('f.txt', "'x'", "'y'")`},
    'c1',
  ],
};

/** Has the agent make the call on a file holding `bytes`; gives back the file's bytes and what the agent was told. */
async function edit(name: string, bytes: Buffer) {
  const {dir, sandbox} = tempSandbox();
  const file = path.join(dir, 'f.txt');
  writeFileSync(file, bytes);
  const events: CoreEvent[] = [];
  const session = new Session({
    model: new MockLanguageModelV4({
      doStream: [callsStep(calls[name]!), textStep('done')],
    }),
    sandbox,
    policy: 'yolo',
    watchWorkspace: false,
    ...(name === 'fs.edit' && {loadTools: async () => scriptModeProvider()}),
    onEvent: e => events.push(e),
  });

  await session.run('edit f.txt');
  session.dispose();
  const told = events.find(e => e.type === 'tool.finished');
  assert.ok(told?.type === 'tool.finished');

  return {after: readFileSync(file), told};
}

for (const name of Object.keys(calls)) {
  test(`${name} refuses a file that isn't UTF-8 and leaves it as it was`, async () => {
    const latin1 = Buffer.from("café = 'x'\n", 'latin1');
    const {after, told} = await edit(name, latin1);

    assert.deepEqual(after, latin1);
    assert.equal(told.ok, false);
    assert.match(told.output ?? '', /f\.txt isn't UTF-8/);
  });

  test(`${name} keeps the byte order mark and the other characters of a UTF-8 file`, async () => {
    const {after, told} = await edit(name, Buffer.from("\uFEFFcafé � = 'x'\n"));

    assert.equal(told.ok, true);
    assert.equal(after.toString(), "\uFEFFcafé � = 'y'\n");
  });
}
