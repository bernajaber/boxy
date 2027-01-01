import assert from 'node:assert/strict';
import {test} from 'node:test';

import {windowKeyPush} from '../src/main/window-keys.ts';
import {panelShortcut} from '../src/renderer/src/app/panel-shortcut.ts';
import {findShortcut} from '../src/renderer/src/features/find/find-shortcut.ts';
import {
  buildKeyboardRows,
  eventToKeyId,
} from '../src/renderer/src/features/settings/keyboard-map-keys.ts';
import {
  SHORTCUT_ENTRIES,
  type ShortcutBinding,
  activeKeyIdsForShortcut,
  bindingForPlatform,
  buildShortcutEntries,
  filterShortcuts,
  formatShortcutKeys,
  matchesAnyShortcut,
  shortcutsForKey,
} from '../src/renderer/src/features/settings/shortcut-catalog.ts';
import {
  captureWindowShortcut,
  isShortcutsCaptureActive,
  registerShortcutsCapture,
} from '../src/renderer/src/lib/shortcuts-capture.ts';
import {type ShortcutId, matchesShortcut} from '../src/shared/shortcuts.ts';

function toKeyboardEvent(
  binding: ShortcutBinding,
  isMac: boolean,
): KeyboardEvent {
  const mods = binding.modifiers;
  const key =
    binding.keyLabel.length === 1
      ? binding.keyLabel.toLowerCase()
      : binding.keyLabel;

  const code =
    binding.chord.codes?.[0] ??
    (/^[a-z]$/.test(key) ? `Key${key.toUpperCase()}` : '');

  return {
    key,
    code,
    metaKey: isMac && mods.includes('primary'),
    ctrlKey: mods.includes('ctrl') || (!isMac && mods.includes('primary')),
    altKey: mods.includes('alt'),
    shiftKey: mods.includes('shift'),
    target: null,
  } as KeyboardEvent;
}

test('builds a 5-row keyboard where every row sums to 15u with platform modifiers', () => {
  for (const isMac of [true, false]) {
    const rows = buildKeyboardRows(isMac);
    assert.equal(rows.length, 5);

    for (const row of rows) {
      const total = row.reduce((sum, key) => sum + (key.width ?? 1), 0);
      assert.ok(
        Math.abs(total - 15) < 0.001,
        `row sum ${total} !== 15 (isMac=${isMac})`,
      );
    }
  }

  const macRows = buildKeyboardRows(true);
  const winRows = buildKeyboardRows(false);
  assert.ok(
    macRows[4]?.some(key => key.id === 'meta-left' && key.label === '⌘'),
  );

  assert.ok(
    winRows[4]?.some(key => key.id === 'ctrl-left' && key.label === 'Ctrl'),
  );

  assert.ok(
    macRows[0]?.some(key => key.id === 'backquote' && key.label === '`'),
  );
});

test('every catalog entry references valid keycap ids on the visual keyboard', () => {
  const entries = buildShortcutEntries({voiceControl: true});

  for (const isMac of [true, false]) {
    const validKeyIds = new Set(
      buildKeyboardRows(isMac)
        .flat()
        .map(k => k.id),
    );

    for (const entry of entries) {
      for (const id of activeKeyIdsForShortcut(entry, isMac)) {
        assert.ok(
          validKeyIds.has(id),
          `unknown key id "${id}" in "${entry.id}" (isMac=${isMac})`,
        );
      }
    }
  }
});

test('catalog matches real Loop matchers for window, panel, find, settings, and quick-open', () => {
  const byId = new Map(SHORTCUT_ENTRIES.map(e => [e.id, e]));

  // Window keys handled in Electron main
  const windowCases: [ShortcutId, string][] = [
    ['close-tab', 'closeKey'],
    ['new-thread', 'newKey'],
    ['new-tab', 'newTabKey'],
    ['settings', 'settingsKey'],
  ];

  for (const [id, expected] of windowCases) {
    const entry = byId.get(id)!;

    for (const [isMac, platform] of [
      [true, 'darwin'],
      [false, 'win32'],
    ] as const) {
      const binding = bindingForPlatform(entry, isMac)!;
      const ev = toKeyboardEvent(binding, isMac);
      assert.equal(
        windowKeyPush(
          {
            type: 'keyDown',
            key: ev.key,
            meta: ev.metaKey,
            control: ev.ctrlKey,
            alt: ev.altKey,
            shift: ev.shiftKey,
          },
          platform,
        ),
        expected,
      );
    }
  }

  // Settings on the web
  for (const isMac of [true, false]) {
    const ev = toKeyboardEvent(
      bindingForPlatform(byId.get('settings')!, isMac)!,
      isMac,
    );

    assert.equal(matchesShortcut('settings', ev, {mac: isMac}), true);
  }

  // Quick open
  for (const isMac of [true, false]) {
    const ev = toKeyboardEvent(
      bindingForPlatform(byId.get('quick-open')!, isMac)!,
      isMac,
    );

    assert.equal(matchesShortcut('quick-open', ev, {mac: isMac}), true);
  }

  // Right panel shortcuts
  const panelCases: [ShortcutId, string][] = [
    ['toggle-panel', 'toggle'],
    ['panel-files', 'files'],
    ['panel-search', 'search'],
    ['panel-changes', 'changes'],
    ['panel-ports', 'ports'],
  ];

  for (const [id, expected] of panelCases) {
    const entry = byId.get(id)!;

    for (const isMac of [true, false]) {
      const binding = bindingForPlatform(entry, isMac);

      if (!binding) {
        assert.equal(isMac, false, `${id} should only be absent off macOS`);
        continue;
      }

      assert.equal(
        panelShortcut(toKeyboardEvent(binding, isMac), isMac),
        expected,
      );
    }
  }

  // Find shortcuts
  const findCases: [ShortcutId, string][] = [
    ['find', 'open'],
    ['find-next', 'next'],
    ['find-prev', 'previous'],
  ];

  for (const [id, expected] of findCases) {
    const entry = byId.get(id)!;

    for (const isMac of [true, false]) {
      const binding = bindingForPlatform(entry, isMac)!;
      assert.equal(
        findShortcut(toKeyboardEvent(binding, isMac), isMac),
        expected,
      );
    }
  }
});

test('formats keycap tokens and active key ids per platform', () => {
  const palette = SHORTCUT_ENTRIES.find(e => e.id === 'palette')!;
  const toggleTerminal = SHORTCUT_ENTRIES.find(
    e => e.id === 'toggle-terminal',
  )!;

  const panelChanges = SHORTCUT_ENTRIES.find(e => e.id === 'panel-changes')!;
  const terminalClear = SHORTCUT_ENTRIES.find(e => e.id === 'terminal-clear')!;

  assert.deepEqual(formatShortcutKeys(palette, true), ['⌘', 'K']);
  assert.deepEqual(formatShortcutKeys(palette, false), ['Ctrl', 'K']);
  assert.deepEqual(activeKeyIdsForShortcut(palette, true), ['meta-left', 'k']);
  assert.deepEqual(activeKeyIdsForShortcut(palette, false), ['ctrl-left', 'k']);

  assert.deepEqual(formatShortcutKeys(toggleTerminal, true), ['⌃', '`']);
  assert.deepEqual(formatShortcutKeys(toggleTerminal, false), ['Ctrl', '`']);
  assert.deepEqual(activeKeyIdsForShortcut(toggleTerminal, true), [
    'ctrl-left',
    'backquote',
  ]);

  assert.deepEqual(formatShortcutKeys(panelChanges, true), ['⌃', '⇧', 'G']);
  assert.deepEqual(formatShortcutKeys(panelChanges, false), [
    'Ctrl',
    'Alt',
    'G',
  ]);

  const archiveThread = SHORTCUT_ENTRIES.find(e => e.id === 'archive-thread')!;
  assert.deepEqual(formatShortcutKeys(archiveThread, true), ['⇧', '⌘', '⌫']);
  assert.deepEqual(formatShortcutKeys(archiveThread, false), [
    'Ctrl',
    'Shift',
    'Backspace',
  ]);

  assert.deepEqual(formatShortcutKeys(terminalClear, true), ['⌘', 'K']);
  assert.deepEqual(formatShortcutKeys(terminalClear, false), [
    'Ctrl',
    'Shift',
    'K',
  ]);
});

test('respects sendKey preference and voiceControl feature flag', () => {
  const defaultEntries = buildShortcutEntries();
  assert.equal(
    defaultEntries.some(e => e.category === 'voice'),
    false,
  );

  assert.deepEqual(
    formatShortcutKeys(
      defaultEntries.find(e => e.id === 'send-message')!,
      true,
    ),
    ['Enter'],
  );

  assert.deepEqual(
    formatShortcutKeys(
      defaultEntries.find(e => e.id === 'new-line')!,
      true,
    ),
    ['⇧', 'Enter'],
  );

  const customEntries = buildShortcutEntries({
    sendKey: 'mod-enter',
    voiceControl: true,
  });

  assert.equal(customEntries.filter(e => e.category === 'voice').length, 3);
  assert.deepEqual(
    formatShortcutKeys(
      customEntries.find(e => e.id === 'send-message')!,
      true,
    ),
    ['⌘', 'Enter'],
  );

  assert.deepEqual(
    formatShortcutKeys(
      customEntries.find(e => e.id === 'new-line')!,
      true,
    ),
    ['Enter'],
  );
});

test('looks up shortcuts bound to modifier keys, multi-key ranges, and filters by platform', () => {
  const macCmd = shortcutsForKey(SHORTCUT_ENTRIES, 'meta-left', true);
  assert.ok(macCmd.some(e => e.id === 'palette'));

  const macBackquote = shortcutsForKey(SHORTCUT_ENTRIES, 'backquote', true);
  assert.deepEqual(
    macBackquote.map(e => e.id),
    ['toggle-terminal'],
  );

  const digit3 = shortcutsForKey(SHORTCUT_ENTRIES, '3', true);
  assert.deepEqual(
    digit3.map(e => e.id),
    ['pick-workspace'],
  );

  // An alternate's keys lead to its shortcut too: Cmd+Shift+] as well as Ctrl+Tab is Next tab (alongside Cmd+] Forward).
  const macBracket = shortcutsForKey(SHORTCUT_ENTRIES, 'bracket-right', true);
  assert.deepEqual(
    macBracket.map(e => e.id),
    ['nav-forward', 'next-tab'],
  );

  const macPanels = filterShortcuts(SHORTCUT_ENTRIES, 'panels', true);
  const winPanels = filterShortcuts(SHORTCUT_ENTRIES, 'panels', false);
  assert.ok(macPanels.some(e => e.id === 'panel-changes'));
  assert.ok(macPanels.some(e => e.id === 'panel-ports'));
  assert.ok(winPanels.some(e => e.id === 'panel-changes'));
  assert.ok(winPanels.some(e => e.id === 'panel-ports'));

  const findNext = SHORTCUT_ENTRIES.find(e => e.id === 'find-next')!;
  const findPrev = SHORTCUT_ENTRIES.find(e => e.id === 'find-prev')!;
  assert.deepEqual(
    findNext.alternates.mac.map(b => b.keyLabel),
    [],
  );

  assert.deepEqual(
    findNext.alternates.win.map(b => b.keyLabel),
    ['F3'],
  );

  assert.deepEqual(
    findPrev.alternates.win.map(b => b.keyLabel),
    ['F3'],
  );
});

test('adapts window and find shortcuts when running on the web (local: false)', () => {
  const webEntries = buildShortcutEntries({local: false});
  const byId = new Map(webEntries.map(e => [e.id, e]));

  assert.deepEqual(formatShortcutKeys(byId.get('new-thread')!, true), [
    '⌥',
    'N',
  ]);

  assert.deepEqual(formatShortcutKeys(byId.get('new-tab')!, false), [
    'Alt',
    'T',
  ]);

  assert.deepEqual(formatShortcutKeys(byId.get('close-tab')!, true), [
    '⌥',
    'W',
  ]);

  assert.equal(byId.has('find'), false);
  assert.equal(byId.has('find-next'), false);
  assert.equal(byId.has('find-prev'), false);
});

test('maps physical keyboard events to visual key ids including shifted codes', () => {
  assert.equal(eventToKeyId({key: 'k', code: 'KeyK'}), 'k');
  assert.equal(eventToKeyId({key: 'K', code: 'KeyK'}), 'k');
  assert.equal(eventToKeyId({key: '<', code: 'Comma'}), 'comma');
  assert.equal(eventToKeyId({key: '!', code: 'Digit1'}), '1');
  assert.equal(eventToKeyId({key: '`', code: 'Backquote'}), 'backquote');
  assert.equal(eventToKeyId({key: 'Meta', code: 'MetaLeft'}), 'meta-left');
  assert.equal(
    eventToKeyId({key: 'Control', code: 'ControlLeft'}),
    'ctrl-left',
  );

  assert.equal(eventToKeyId({key: 'Alt', code: 'AltLeft'}), 'alt-left');
  assert.equal(eventToKeyId({key: 'Escape', code: 'Escape'}), 'esc');
  assert.equal(eventToKeyId({key: ' ', code: 'Space'}), 'space');
  assert.equal(eventToKeyId({key: 'F12', code: 'F12'}), null);
});

test('shortcuts-capture routes window shortcuts while registered and cleans up', () => {
  assert.equal(isShortcutsCaptureActive(), false);
  assert.equal(captureWindowShortcut('w'), false);

  const received: string[] = [];
  const unregister = registerShortcutsCapture(id => received.push(id));

  assert.equal(isShortcutsCaptureActive(), true);
  assert.equal(captureWindowShortcut('w'), true);
  assert.equal(captureWindowShortcut(','), true);
  assert.deepEqual(received, ['w', ',']);

  unregister();
  assert.equal(isShortcutsCaptureActive(), false);
  assert.equal(captureWindowShortcut('n'), false);
});

test('matchesAnyShortcut matches exact modifier bindings and ignores unbound modified combos', () => {
  const entries = buildShortcutEntries();

  // Cmd+K on macOS matches palette
  assert.equal(
    matchesAnyShortcut(
      {
        key: 'k',
        code: 'KeyK',
        metaKey: true,
        ctrlKey: false,
        altKey: false,
        shiftKey: false,
      },
      entries,
      true,
    ),
    true,
  );

  // Ctrl+C / Cmd+C and Ctrl+A / Cmd+A are not listed shortcuts even though bare C is bound
  // (the image viewer's Cmd+C is kept out of Settings)
  for (const isMac of [true, false]) {
    assert.equal(
      matchesAnyShortcut(
        {
          key: 'c',
          code: 'KeyC',
          metaKey: isMac,
          ctrlKey: !isMac,
          altKey: false,
          shiftKey: false,
        },
        entries,
        isMac,
      ),
      false,
    );

    assert.equal(
      matchesAnyShortcut(
        {
          key: 'a',
          code: 'KeyA',
          metaKey: isMac,
          ctrlKey: !isMac,
          altKey: false,
          shiftKey: false,
        },
        entries,
        isMac,
      ),
      false,
    );
  }

  // Bare C matches comment-selection
  assert.equal(
    matchesAnyShortcut(
      {
        key: 'c',
        code: 'KeyC',
        metaKey: false,
        ctrlKey: false,
        altKey: false,
        shiftKey: false,
      },
      entries,
      false,
    ),
    true,
  );

  // Ctrl+Shift+E on Windows matches panel-files
  assert.equal(
    matchesAnyShortcut(
      {
        key: 'E',
        code: 'KeyE',
        metaKey: false,
        ctrlKey: true,
        altKey: false,
        shiftKey: true,
      },
      entries,
      false,
    ),
    true,
  );
});
