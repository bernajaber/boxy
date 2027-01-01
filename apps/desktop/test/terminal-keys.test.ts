import assert from 'node:assert/strict';
import {test} from 'node:test';

import {
  parseAlacrittyKeybinds,
  parseAppleTerminalKeyMap,
  parseGhosttyKeybinds,
  parseITerm2KeyMap,
  parseKittyKeybinds,
  parseVsCodeKeybinds,
  parseWezTermKeybinds,
  parseWindowsTerminalKeybinds,
  parseZedKeybinds,
} from '../src/main/terminal-key-parsers.ts';
import {
  NATURAL_TEXT_EDITING_BINDINGS,
  encodeTerminalKeyBinding,
  findTerminalKeyConflict,
  findWindowReservation,
  matchTerminalKeyBinding,
  normalizeTerminalKeyBindings,
  parseTerminalKeyCombo,
  previewTerminalKeyBinding,
} from '../src/shared/terminal-keys.ts';

test('encodeTerminalKeyBinding encodes escape, hex, text, and ignore actions', () => {
  assert.equal(
    encodeTerminalKeyBinding({action: 'escape', value: 'b'}),
    '\x1bb',
  );

  assert.equal(
    encodeTerminalKeyBinding({action: 'hex', value: '0x1b 0x7f'}),
    '\x1b\x7f',
  );

  assert.equal(
    encodeTerminalKeyBinding({action: 'hex', value: '0x01\n0x01'}),
    '\x01\x01',
  );

  assert.equal(
    encodeTerminalKeyBinding({action: 'text', value: '\\x1b\\r'}),
    '\x1b\r',
  );

  assert.equal(
    encodeTerminalKeyBinding({action: 'text', value: '\\u001b[1;5D'}),
    '\x1b[1;5D',
  );

  assert.equal(encodeTerminalKeyBinding({action: 'ignore', value: ''}), '');
  assert.equal(
    encodeTerminalKeyBinding({action: 'hex', value: 'not-hex'}),
    null,
  );
});

test('previewTerminalKeyBinding formats valid payloads and reports invalid hex', () => {
  assert.deepEqual(previewTerminalKeyBinding('escape', 'b'), {
    ok: true,
    text: 'ESC b  (0x1b 0x62)',
  });

  assert.deepEqual(previewTerminalKeyBinding('hex', '0x1b 0x7f'), {
    ok: true,
    text: '0x1b 0x7f',
  });

  assert.equal(previewTerminalKeyBinding('hex', '0xzz').ok, false);
});

test('parseTerminalKeyCombo normalizes aliases and modifier order', () => {
  assert.deepEqual(parseTerminalKeyCombo('super+shift+left'), {
    key: 'ArrowLeft',
    mods: ['shift', 'meta'],
  });

  assert.deepEqual(parseTerminalKeyCombo('opt+backspace'), {
    key: 'Backspace',
    mods: ['alt'],
  });

  assert.deepEqual(parseTerminalKeyCombo('ctrl+shift+enter'), {
    key: 'Enter',
    mods: ['ctrl', 'shift'],
  });

  assert.deepEqual(parseTerminalKeyCombo('cmd+k'), {
    key: 'k',
    mods: ['meta'],
  });
});

test('matchTerminalKeyBinding matches events, handles macOS Option code fallback, and skips reserved window keys', () => {
  const bindings = normalizeTerminalKeyBindings([
    ...NATURAL_TEXT_EDITING_BINDINGS,
    {
      id: 'opt-b',
      key: 'b',
      mods: ['alt'],
      action: 'escape',
      value: 'b',
    },
    {
      id: 'reserved-cmd-w',
      key: 'w',
      mods: ['meta'],
      action: 'hex',
      value: '0x17',
    },
  ]);

  // Direct arrow match
  const wordLeft = matchTerminalKeyBinding(
    bindings,
    {
      key: 'ArrowLeft',
      code: 'ArrowLeft',
      ctrlKey: false,
      altKey: true,
      shiftKey: false,
      metaKey: false,
    },
    true,
  );

  assert.equal(wordLeft?.id, 'natural-word-left');

  // macOS Option+B produces '∫' as event.key, but event.code is 'KeyB'
  const optB = matchTerminalKeyBinding(
    bindings,
    {
      key: '∫',
      code: 'KeyB',
      ctrlKey: false,
      altKey: true,
      shiftKey: false,
      metaKey: false,
    },
    true,
  );

  assert.equal(optB?.id, 'opt-b');

  // Reserved Cmd+W on macOS is skipped at runtime
  const cmdW = matchTerminalKeyBinding(
    bindings,
    {
      key: 'w',
      code: 'KeyW',
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      metaKey: true,
    },
    true,
  );

  assert.equal(cmdW, null);
  assert.equal(
    findWindowReservation({key: 'w', mods: ['meta']}, true),
    'Close tab',
  );

  assert.equal(
    findTerminalKeyConflict({key: 'd', mods: ['meta']}, [], null, true)?.scope,
    'app',
  );
});

test('parseITerm2KeyMap handles 4-part hex keys, NumericPad bit, newline hex bytes, and profile-over-global precedence', () => {
  const globalMap = {
    '0xf702-0x280000-0x7b-0x1': {Action: 10, Text: 'x', Label: 'Global'},
  };

  const profileMap = {
    '0xf702-0x300000-0x7b-0x1': {Action: 11, Text: '0x01\n0x01', Label: ''},
    '0xf703-0x280000-0x7c-0x1': {Action: 10, Text: 'f', Label: ''},
    '0xf703-0x300000-0x7c-0x1': {Action: 11, Text: '0x05', Label: ''},
    '0x7f-0x100000-0x33-0x1': {Action: 11, Text: '0x15', Label: ''},
    '0xf702-0x280000-0x7b-0x1': {Action: 10, Text: 'b', Label: ''},
  };

  const parsed = parseITerm2KeyMap(profileMap, globalMap);
  assert.equal(parsed.length, 5);

  const byKey = new Map(parsed.map(b => [`${b.mods.join('+')}+${b.key}`, b]));
  assert.equal(byKey.get('alt+ArrowLeft')?.value, 'b');
  assert.equal(byKey.get('alt+ArrowLeft')?.label, 'Word left');
  assert.equal(byKey.get('alt+ArrowRight')?.value, 'f');
  assert.equal(byKey.get('meta+ArrowLeft')?.value, '0x01 0x01');
  assert.equal(byKey.get('meta+ArrowRight')?.value, '0x05');
  assert.equal(byKey.get('meta+Backspace')?.value, '0x15');
  assert.equal(byKey.get('meta+Backspace')?.origin, 'iTerm2');
});

test('parseAppleTerminalKeyMap parses Terminal.app keyMapBoundKeys', () => {
  const parsed = parseAppleTerminalKeyMap({
    '~F702': '\x1bb',
    '@F703': '\x05',
  });

  assert.equal(parsed.length, 2);
  assert.equal(parsed[0]?.key, 'ArrowLeft');
  assert.deepEqual(parsed[0]?.mods, ['alt']);
  assert.equal(parsed[0]?.value, '\\x1bb');
  assert.equal(parsed[0]?.origin, 'Terminal');
});

test('parseGhosttyKeybinds parses text:, esc:, csi:, ignore, and skips sequences', () => {
  const parsed = parseGhosttyKeybinds([
    'shift+enter=text:\\x1b\\r',
    'global:alt+left=esc:b',
    'ctrl+shift+k=csi:2J',
    'alt+x=ignore',
    'ctrl+a>n=text:skip-sequence',
  ]);

  assert.equal(parsed.length, 4);
  assert.deepEqual(parsed[0], {
    id: 'ghostty-0-Enter',
    key: 'Enter',
    mods: ['shift'],
    action: 'text',
    value: '\\x1b\\r',
    label: 'Newline',
    origin: 'Ghostty',
  });

  assert.equal(parsed[1]?.action, 'escape');
  assert.equal(parsed[1]?.value, 'b');
  assert.equal(parsed[2]?.action, 'escape');
  assert.equal(parsed[2]?.value, '[2J');
  assert.equal(parsed[3]?.action, 'ignore');
});

test('parseKittyKeybinds, parseAlacrittyKeybinds, parseWezTermKeybinds, parseWindowsTerminalKeybinds, parseVsCodeKeybinds, parseZedKeybinds', () => {
  const kitty = parseKittyKeybinds(`
    # comment
    map shift+enter send_text all \\x1b\\r
    map alt+x no_op
  `);

  assert.equal(kitty.length, 2);
  assert.equal(kitty[0]?.key, 'Enter');
  assert.equal(kitty[0]?.value, '\\x1b\\r');
  assert.equal(kitty[1]?.action, 'ignore');

  const alacritty = parseAlacrittyKeybinds(`
    [[keyboard.bindings]]
    key = "Return"
    mods = "Shift"
    chars = "\\x1b\\r"
  `);

  assert.equal(alacritty.length, 1);
  assert.equal(alacritty[0]?.key, 'Enter');
  assert.deepEqual(alacritty[0]?.mods, ['shift']);

  const wez = parseWezTermKeybinds(`
    config.keys = {
      {key = 'Enter', mods = 'SHIFT', action = wezterm.action.SendString('\\x1b\\r')},
    }
  `);

  assert.equal(wez.length, 1);
  assert.equal(wez[0]?.key, 'Enter');
  assert.equal(wez[0]?.origin, 'WezTerm');

  const wt = parseWindowsTerminalKeybinds({
    actions: [
      {keys: 'shift+enter', command: {action: 'sendInput', input: '\x1b\r'}},
    ],
  });

  assert.equal(wt.length, 1);
  assert.equal(wt[0]?.value, '\\x1b\\r');

  const vscode = parseVsCodeKeybinds(
    `[
      // shift+enter in Claude Code
      {"key": "shift+enter", "command": "workbench.action.terminal.sendSequence", "args": {"text": "\\u001b\\r"}},
    ]`,
    'Cursor',
  );

  assert.equal(vscode.length, 1);
  assert.equal(vscode[0]?.origin, 'Cursor');
  assert.equal(vscode[0]?.value, '\\x1b\\r');

  const zed = parseZedKeybinds(`[
    {
      "context": "Terminal",
      "bindings": {
        "shift-enter": ["terminal::SendText", "\\u001b\\r"]
      }
    }
  ]`);

  assert.equal(zed.length, 1);
  assert.equal(zed[0]?.key, 'Enter');
  assert.deepEqual(zed[0]?.mods, ['shift']);
  assert.equal(zed[0]?.origin, 'Zed');
});

test('regression: Space bindings, Shift+punctuation, UTF-8 hex, and Cmd+Shift+[] reservation', () => {
  const spaceCombo = parseTerminalKeyCombo('ctrl+space');
  assert.deepEqual(spaceCombo, {key: ' ', mods: ['ctrl']});

  const normalized = normalizeTerminalKeyBindings([
    {id: 'sp', key: ' ', mods: ['ctrl'], action: 'hex', value: '0x00'},
  ]);

  assert.equal(normalized.length, 1);
  assert.equal(normalized[0]?.key, ' ');

  const slashBindings = normalizeTerminalKeyBindings([
    {
      id: 'slash',
      key: '/',
      mods: ['ctrl', 'shift'],
      action: 'text',
      value: 'SLASH_OK',
    },
  ]);

  const slashMatch = matchTerminalKeyBinding(
    slashBindings,
    {
      key: '?',
      code: 'Slash',
      ctrlKey: true,
      altKey: false,
      shiftKey: true,
      metaKey: false,
    },
    true,
  );

  assert.equal(slashMatch?.id, 'slash');

  assert.equal(
    encodeTerminalKeyBinding({action: 'hex', value: '0xc3 0xa9'}),
    'é',
  );

  assert.equal(
    findWindowReservation({key: '[', mods: ['meta', 'shift']}, true),
    'Previous tab',
  );

  assert.equal(
    findWindowReservation({key: ']', mods: ['meta', 'shift']}, true),
    'Next tab',
  );

  assert.equal(findWindowReservation({key: '[', mods: ['meta']}, true), 'Back');

  assert.equal(
    findWindowReservation({key: ']', mods: ['meta']}, true),
    'Forward',
  );

  assert.equal(
    findWindowReservation({key: 'ArrowLeft', mods: ['alt']}, false),
    'Back',
  );

  assert.equal(
    findWindowReservation({key: 'ArrowRight', mods: ['alt']}, false),
    'Forward',
  );

  // macOS Option+Left (word movement) and non-macOS Ctrl+[ (Escape) stay unreserved.
  assert.equal(
    findWindowReservation({key: 'ArrowLeft', mods: ['alt']}, true),
    null,
  );

  assert.equal(findWindowReservation({key: '[', mods: ['ctrl']}, false), null);

  // On the web build (local: false), desktop-only Back/Forward keys are not reserved.
  assert.equal(
    findWindowReservation({key: '[', mods: ['meta']}, true, false),
    null,
  );

  assert.equal(
    findWindowReservation({key: ']', mods: ['meta']}, true, false),
    null,
  );

  assert.equal(
    findWindowReservation({key: 'ArrowLeft', mods: ['alt']}, false, false),
    null,
  );

  assert.equal(
    findWindowReservation({key: 'ArrowRight', mods: ['alt']}, false, false),
    null,
  );

  assert.equal(
    matchTerminalKeyBinding(
      [
        {
          id: 'alt-left-web',
          key: 'ArrowLeft',
          mods: ['alt'],
          action: 'escape',
          value: 'b',
        },
      ],
      {
        key: 'ArrowLeft',
        code: 'ArrowLeft',
        ctrlKey: false,
        altKey: true,
        shiftKey: false,
        metaKey: false,
      },
      false,
      false,
    )?.id,
    'alt-left-web',
  );

  // Saved terminal bindings on reserved Back/Forward keys are skipped at runtime.
  assert.equal(
    matchTerminalKeyBinding(
      [
        {
          id: 'cmd-bracket-left',
          key: '[',
          mods: ['meta'],
          action: 'text',
          value: 'x',
        },
      ],
      {
        key: '[',
        code: 'BracketLeft',
        ctrlKey: false,
        altKey: false,
        shiftKey: false,
        metaKey: true,
      },
      true,
    ),
    null,
  );

  assert.equal(
    matchTerminalKeyBinding(
      [
        {
          id: 'alt-left',
          key: 'ArrowLeft',
          mods: ['alt'],
          action: 'escape',
          value: 'b',
        },
      ],
      {
        key: 'ArrowLeft',
        code: 'ArrowLeft',
        ctrlKey: false,
        altKey: true,
        shiftKey: false,
        metaKey: false,
      },
      false,
    ),
    null,
  );

  assert.deepEqual(parseTerminalKeyCombo('ctrl++'), {
    key: '+',
    mods: ['ctrl'],
  });

  assert.deepEqual(parseTerminalKeyCombo('cmd--'), {
    key: '-',
    mods: ['meta'],
  });
});

test('regression: parser edge cases (iTerm2 Action 12/0x19, WezTerm LEADER, Ghostty =, kitty #, Alacritty data, JSONC strings)', () => {
  const iterm = parseITerm2KeyMap({
    '0xd-0x20000': {Action: 12, Text: '\\n'},
    '0x19-0x20000': {Action: 10, Text: '[Z'},
    '0x61-0x100000': {Action: 11, Text: 'not-hex'},
  });

  const shiftEnter = iterm.find(b => b.key === 'Enter');
  assert.equal(shiftEnter?.value, '\\n');
  assert.ok(shiftEnter);
  assert.equal(encodeTerminalKeyBinding(shiftEnter), '\n');
  assert.equal(iterm.find(b => b.key === 'Tab')?.value, '[Z');
  assert.equal(
    iterm.find(b => b.key === 'a'),
    undefined,
  );

  const wez = parseWezTermKeybinds(`
    { key = "x", mods = "LEADER", action = wezterm.action.SendString("bad") },
    { key = "Enter", mods = "SHIFT", action = wezterm.action{SendString="\\27\\r"} },
  `);

  assert.equal(wez.length, 1);
  const wezFirst = wez[0];
  assert.ok(wezFirst);
  assert.equal(wezFirst.key, 'Enter');
  assert.equal(encodeTerminalKeyBinding(wezFirst), '\x1b\r');

  const ghostty = parseGhosttyKeybinds([
    'alt+left=esc:b',
    'cmd+==text:EQ',
    'alt+left=unbind',
  ]);

  assert.equal(ghostty.length, 1);
  assert.equal(ghostty[0]?.key, '=');
  assert.equal(ghostty[0]?.value, 'EQ');

  const kitty = parseKittyKeybinds('map alt+3 send_text all   #');
  assert.equal(kitty.length, 1);
  assert.equal(kitty[0]?.value, '#');

  const alac = parseAlacrittyKeybinds({
    keyboard: {
      bindings: [{key: 'Return', mods: 'Shift', chars: '\\x1b\\r'}],
    },
  });

  assert.equal(alac.length, 1);
  assert.equal(alac[0]?.key, 'Enter');

  const vscode = parseVsCodeKeybinds(
    `[{"key": "alt+j", "command": "workbench.action.terminal.sendSequence", "args": {"text": "[, ]"},}]`,
  );

  assert.equal(vscode.length, 1);
  assert.equal(vscode[0]?.value, '[, ]');

  const wt = parseWindowsTerminalKeybinds({
    actions: [
      {
        keys: ['alt+left', 'ctrl+left'],
        command: {action: 'sendInput', input: '\x1bb'},
      },
    ],
  });

  assert.equal(wt.length, 2);
});
