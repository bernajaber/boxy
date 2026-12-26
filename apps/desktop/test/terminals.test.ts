import assert from 'node:assert/strict';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

import {
  DEFAULT_TERMINAL_SHELL_CONFIG,
  isValidEnvVarKey,
  normalizeTerminalShellConfig,
  parseShellArgs,
  TerminalConfigStore,
} from '../src/main/terminal-config.ts';
import {Terminals} from '../src/main/terminals.ts';
import {
  parseCssFontSizePx,
  parseCssLineHeightPx,
} from '../src/renderer/src/lib/code-style.ts';
import {
  applyTerminalDefaults,
  getTerminalSettings,
  resetTerminalSettings,
  setTerminalSettings,
} from '../src/renderer/src/lib/terminal-settings.ts';

test('parseShellArgs handles whitespace, quotes, and escapes', () => {
  assert.deepEqual(parseShellArgs(''), []);
  assert.deepEqual(parseShellArgs('  -l   -i  '), ['-l', '-i']);
  assert.deepEqual(parseShellArgs('-c "echo hello world"'), [
    '-c',
    'echo hello world',
  ]);

  assert.deepEqual(parseShellArgs("-o 'foo bar' --flag=a\\ b"), [
    '-o',
    'foo bar',
    '--flag=a b',
  ]);
});

test('TerminalConfigStore persists and normalizes shell config', () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-term-cfg-'));
  const store = new TerminalConfigStore(() => dir);
  assert.deepEqual(store.get(), DEFAULT_TERMINAL_SHELL_CONFIG);

  const saved = store.set({
    shell: '/bin/sh',
    args: '-l',
    startupCommand: 'echo ready',
    env: [{key: 'FOO', value: 'bar'}],
  });

  assert.equal(saved.shell, '/bin/sh');

  const reloaded = new TerminalConfigStore(() => dir);
  assert.deepEqual(reloaded.get(), saved);
});

test('normalizeTerminalShellConfig rejects invalid and prototype env keys', () => {
  assert.equal(isValidEnvVarKey('STARSHIP_CONFIG'), true);
  assert.equal(isValidEnvVarKey('FOO=BAR'), false);
  assert.equal(isValidEnvVarKey('__proto__'), false);
  assert.equal(isValidEnvVarKey('constructor'), false);
  assert.equal(isValidEnvVarKey('prototype'), false);
  assert.equal(isValidEnvVarKey('BAD\0KEY'), false);
  assert.equal(isValidEnvVarKey(''), false);

  const normalized = normalizeTerminalShellConfig({
    shell: '/bin/sh',
    args: '',
    startupCommand: '',
    env: [
      {key: 'GOOD_KEY', value: 'ok'},
      {key: 'FOO=BAR', value: 'injected'},
      {key: '__proto__', value: 'polluted'},
      {key: 'constructor', value: 'nope'},
      {key: '   ', value: 'blank'},
    ],
  });

  assert.deepEqual(normalized.env, [{key: 'GOOD_KEY', value: 'ok'}]);
});

test('setTerminalSettings clamps on write and keeps in-memory state when storage throws', () => {
  const store = new Map<string, string>();
  let failWrites = false;

  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        if (failWrites) throw new Error('QuotaExceededError');
        store.set(k, v);
      },
      removeItem: (k: string) => {
        if (failWrites) throw new Error('QuotaExceededError');
        store.delete(k);
      },
    },
  });

  resetTerminalSettings();
  setTerminalSettings({
    fontSize: 999,
    lineHeight: -5,
    scrollback: 999_999_999,
    fontFamily: 'A'.repeat(500),
  });

  const clamped = getTerminalSettings();
  assert.equal(clamped.fontSize, 24);
  assert.equal(clamped.lineHeight, 1);
  assert.equal(clamped.scrollback, 100_000);
  assert.equal(clamped.fontFamily.length, 300);

  failWrites = true;
  setTerminalSettings({fontSize: 16, cursorStyle: 'bar'});
  const inMemory = getTerminalSettings();
  assert.equal(inMemory.fontSize, 16);
  assert.equal(inMemory.cursorStyle, 'bar');
  applyTerminalDefaults({source: 'Ghostty', paddingX: 8});
  assert.equal(getTerminalSettings().fontSize, 16);
  assert.equal(getTerminalSettings().paddingX, 8);
  resetTerminalSettings();
  applyTerminalDefaults(null);
  assert.equal(getTerminalSettings().fontSize, null);

  failWrites = false;
  resetTerminalSettings();
});

test('CSS font size and line height parsers handle px, %, unitless, and reject misparsed units', () => {
  assert.equal(parseCssFontSizePx('14px'), 14);
  assert.equal(parseCssFontSizePx('14'), 14);
  assert.equal(parseCssFontSizePx('1rem'), null);
  assert.equal(parseCssFontSizePx('-5px'), null);

  assert.equal(parseCssLineHeightPx('21px', 14), 21);
  assert.equal(parseCssLineHeightPx('1.5', 14), 21);
  assert.equal(parseCssLineHeightPx('150%', 14), 21);
  assert.equal(parseCssLineHeightPx('1.5rem', 14), null);
});

test('what is written before the shell starts is typed once it does', async () => {
  // A plain shell with no profile to read starts fast, whatever the machine's own shell loads.
  process.env.SHELL = '/bin/sh';
  process.env.HOME = mkdtempSync(join(tmpdir(), 'loop-home-'));
  let out = '';
  const terminals = new Terminals({
    onData: (_id, data) => void (out += data),
    onExit: () => undefined,
  });

  const id = terminals.start(mkdtempSync(join(tmpdir(), 'loop-term-')));
  terminals.write(id, 'echo ran-$((40+2))\r');
  terminals.resize(id, 80, 24);

  try {
    const deadline = Date.now() + 10_000;
    while (!out.includes('ran-42') && Date.now() < deadline)
      await new Promise(r => setTimeout(r, 50));
    assert.match(out, /ran-42/);
  } finally {
    terminals.shutdown();
  }
});

test('configured shell, env vars, and startup command are applied on spawn', async () => {
  process.env.HOME = mkdtempSync(join(tmpdir(), 'loop-home-'));
  let out = '';
  const terminals = new Terminals(
    {
      onData: (_id, data) => void (out += data),
      onExit: () => undefined,
    },
    () =>
      process.platform === 'win32'
        ? {
            shell: 'powershell.exe',
            args: '-NoProfile',
            startupCommand:
              'Write-Output "boot:${env:LOOP_CUSTOM}:${env:TERM_PROGRAM}"',
            env: [{key: 'LOOP_CUSTOM', value: 'hello-hook'}],
          }
        : {
            shell: '/bin/sh',
            args: '',
            startupCommand: 'echo "boot:$LOOP_CUSTOM:$TERM_PROGRAM"',
            env: [{key: 'LOOP_CUSTOM', value: 'hello-hook'}],
          },
  );

  const id = terminals.start(mkdtempSync(join(tmpdir(), 'loop-term-')));
  terminals.resize(id, 80, 24);

  try {
    const deadline = Date.now() + 10_000;
    while (!out.includes('boot:hello-hook:Boxy') && Date.now() < deadline)
      await new Promise(r => setTimeout(r, 50));
    assert.match(out, /boot:hello-hook:Boxy/);
  } finally {
    terminals.shutdown();
  }
});

test("a terminal keeps the user's own variables, not the address of Boxy's database", async () => {
  process.env.HOME = mkdtempSync(join(tmpdir(), 'loop-home-'));
  process.env.TERMTEST_API_KEY = 'mine';
  process.env.N8N_WERK_LOCAL_PG_URL = 'postgres://not-real';
  let out = '';
  const terminals = new Terminals(
    {
      onData: (_id, data) => void (out += data),
      onExit: () => undefined,
    },
    () =>
      process.platform === 'win32'
        ? {
            shell: 'powershell.exe',
            args: '-NoProfile',
            startupCommand:
              'Write-Output "has:${env:TERMTEST_API_KEY}:${env:N8N_WERK_LOCAL_PG_URL}:"',
            env: [],
          }
        : {
            shell: '/bin/sh',
            args: '',
            startupCommand:
              'echo "has:$TERMTEST_API_KEY:$N8N_WERK_LOCAL_PG_URL:"',
            env: [],
          },
  );

  const id = terminals.start(mkdtempSync(join(tmpdir(), 'loop-term-')));
  terminals.resize(id, 80, 24);

  try {
    const deadline = Date.now() + 10_000;
    while (!out.includes('has:mine:') && Date.now() < deadline)
      await new Promise(r => setTimeout(r, 50));
    assert.match(out, /has:mine::/);
  } finally {
    terminals.shutdown();
    delete process.env.TERMTEST_API_KEY;
    delete process.env.N8N_WERK_LOCAL_PG_URL;
  }
});
