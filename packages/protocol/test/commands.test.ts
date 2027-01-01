import assert from 'node:assert/strict';
import {test} from 'node:test';

import {shortCommand} from '../src/commands.ts';

test('a command is named the way people say it', () => {
  const cases: [string, string][] = [
    ['pnpm release:mac', 'pnpm release:mac'],
    ['pnpm --filter @n8n-werk/desktop dev', 'pnpm dev'],
    ['zsh .n8n-loop/previews/abc/demo/fake-build.sh', 'fake-build.sh'],
    ['FOO=1 BAR=2 node scripts/a.mjs --watch', 'a.mjs'],
    ['cd apps/desktop && pnpm dev', 'pnpm dev'],
    ['python3 -m http.server 8000', 'http.server'],
    ['npx vite', 'npx vite'],
    ['"./run tests.sh"', 'run tests.sh'],
    ['bash', 'bash'],
    ['/usr/local/bin/redis-server', 'redis-server'],
    [String.raw`C:\Tools\node.exe C:\repo\scripts\build.js`, 'build.js'],
    [String.raw`C:\Program Files\nodejs\node.exe scripts\dev.mjs`, 'dev.mjs'],
    [String.raw`C:\Tools\git.exe status`, 'git.exe status'],
  ];

  for (const [command, name] of cases)
    assert.equal(shortCommand(command), name, command);
});

test('a long name is cut', () => {
  const name = shortCommand(`./${'x'.repeat(80)}`);
  assert.equal(name.length, 40);
  assert.ok(name.endsWith('…'));
});
