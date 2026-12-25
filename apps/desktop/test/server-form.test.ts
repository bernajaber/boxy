import assert from 'node:assert/strict';
import {test} from 'node:test';

import {
  clashingName,
  joinCommand,
  splitCommand,
} from '../src/renderer/src/features/mcp/server-form.ts';

test('editing a command server without touching its command keeps every argument', () => {
  const commands = [
    ['npx', '-y', 'server', '{"a": 1}'],
    ['sh', '-c', 'echo "hi there" && echo \'bye\''],
    ['C:\\Program Files\\nodejs\\npx.cmd', 'C:\\my dir\\', '\\\\srv\\share\\x'],
    ['server', '', '"', "'", "'\"'", "it's", 'two\nlines', '--name="a b"'],
  ];

  for (const [command, ...args] of commands)
    assert.deepEqual(splitCommand(joinCommand(command!, args)), [
      command,
      ...args,
    ]);
});

test('a typed command line splits on spaces outside quotes', () => {
  assert.deepEqual(
    splitCommand(
      '  "C:\\my dir\\npx.cmd"  --port 1 --name="a b" \'{"x": 1}\' ',
    ),
    ['C:\\my dir\\npx.cmd', '--port', '1', '--name=a b', '{"x": 1}'],
  );

  assert.deepEqual(splitCommand('say it\'s 5"'), ['say', "it's", '5"']);
  assert.throws(() => splitCommand('  '), /Enter the command/);
});

test("a server can't take the name of another one, but an edited server keeps its own", () => {
  const taken = ['alpha', 'beta'];
  assert.equal(clashingName(['beta'], taken, 'alpha'), 'beta');
  assert.equal(clashingName(['alpha'], taken, 'alpha'), undefined);
  assert.equal(clashingName(['gamma'], taken, 'alpha'), undefined);
  assert.equal(clashingName(['gamma', 'alpha'], taken), 'alpha');
});
