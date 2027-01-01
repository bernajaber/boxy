import assert from 'node:assert/strict';
import {test} from 'node:test';

import {
  DEFAULT_KEYMAP,
  defaultKeymap,
  type VimContext,
  type VimKeymap,
} from '@n8n-werk/protocol/host-api/vim-keymap';

import {
  contextsFor,
  focusKind,
  modeOf,
  regionOf,
} from '../src/renderer/src/features/vim/contexts.ts';
import {hintsFor} from '../src/renderer/src/features/vim/hints.ts';
import {readKeys} from '../src/renderer/src/features/vim/key-names.ts';
import {applyKeymapOps} from '../src/renderer/src/features/vim/keymap.ts';
import {
  gateKey,
  isAltAfterChord,
  isAppChord,
  keepsForText,
  keyToken,
  type KeyRun,
  type KeyStep,
  matchKeys,
  NO_RUN,
  readKey,
  takeKey,
  tookAltChord,
  TYPED_RUN_MS,
} from '../src/renderer/src/features/vim/keys.ts';
import {neighbour} from '../src/renderer/src/features/vim/panes.ts';

const key = (k: string, mods: Partial<KeyboardEvent> = {}) =>
  ({
    key: k,
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    ...mods,
  }) as KeyboardEvent;

/** A stand-in for an element inside whatever a selector with `marker` in it matches. */
const inside = (marker: string) => ({
  closest: (selector: string) => (selector.includes(marker) ? {} : null),
});

const plain = inside('nothing matches this');
const composer = inside('[contenteditable]');
const input = inside('input');
const terminal = inside('.xterm');
const editor = inside('.monaco-editor');
const frame = inside('iframe');
const dialog = inside('[role="dialog"]');

const TRANSCRIPT: VimContext[] = ['transcript', 'normal', 'anywhere'];
const SIDEBAR: VimContext[] = ['sidebar', 'normal', 'anywhere'];

/** The command a run of keys ends in, typed one key at a time; the last match when it never completes. */
function type(
  keys: string,
  contexts: VimContext[],
  keymap: VimKeymap = DEFAULT_KEYMAP,
) {
  let pending = '';
  let result: string = 'none';

  for (const token of keys.split(' ')) {
    const match = matchKeys(keymap, contexts, pending, token);
    pending = match.kind === 'pending' ? match.keys : '';
    result = match.kind === 'run' ? match.command : match.kind;
  }

  return result;
}

const COMPOSER: VimContext[] = ['composer', 'anywhere'];

/**
 * Each key's step as `readKey` gives it, pressed one after another `gap` ms apart, in a field when `typing`. Only
 * the last step of a run is what the run does.
 */
function press(
  keys: string,
  contexts: VimContext[],
  {
    typing = false,
    gap = 50,
    keymap = DEFAULT_KEYMAP,
  }: {typing?: boolean; gap?: number; keymap?: VimKeymap} = {},
): KeyStep[] {
  let run: KeyRun = NO_RUN;
  let now = 1000;

  return keys.split(' ').map(token => {
    now += gap;
    const step = readKey(keymap, contexts, run, token, now, typing);
    run = step.kind === 'pending' ? step.run : NO_RUN;

    return step;
  });
}

/** What the keys put in a field: each key let through is typed, and a run that completes takes its text back. */
function typedOut(steps: readonly KeyStep[], keys: string): string {
  let text = '';

  keys.split(' ').forEach((token, i) => {
    const step = steps[i];
    if (step?.kind === 'run')
      text = text.slice(0, text.length - step.untype.length);
    else if (!step?.take) text += token === 'Space' ? ' ' : token;
  });

  return text;
}

test('a key press is named as bindings write it', () => {
  assert.equal(keyToken(key('j')), 'j');
  assert.equal(keyToken(key('G', {shiftKey: true})), 'G');
  assert.equal(keyToken(key(':', {shiftKey: true})), ':');
  assert.equal(keyToken(key(' ')), 'Space');
  assert.equal(keyToken(key('Escape')), 'Esc');
  assert.equal(keyToken(key('Enter')), 'Enter');
  assert.equal(keyToken(key('d', {ctrlKey: true})), 'C-d');
  // Caps lock or a layout that sends the capital still names the chord by its letter.
  assert.equal(keyToken(key('H', {ctrlKey: true})), 'C-h');
  assert.equal(keyToken(key('H', {ctrlKey: true, shiftKey: true})), 'C-S-h');
  // A character says itself that Shift typed it, whichever key that is on the keyboard.
  assert.equal(keyToken(key('!', {ctrlKey: true, shiftKey: true})), 'C-!');
  assert.equal(keyToken(key('/', {ctrlKey: true, shiftKey: true})), 'C-/');
  assert.equal(
    keyToken(key('Enter', {ctrlKey: true, shiftKey: true})),
    'C-S-Enter',
  );

  assert.equal(keyToken(key('h', {altKey: true})), 'A-h');
  assert.equal(keyToken(key('H', {altKey: true, shiftKey: true})), 'A-S-h');
});

test("modifiers alone and the app's own chords have no name", () => {
  assert.equal(keyToken(key('Shift', {shiftKey: true})), null);
  assert.equal(keyToken(key('Control', {ctrlKey: true})), null);
  assert.equal(keyToken(key('k', {metaKey: true})), null);
  assert.equal(keyToken(key('Alt', {altKey: true})), null);
  // Ctrl with Alt is AltGr on Windows, which types: ł on a Polish keyboard.
  assert.equal(keyToken(key('ł', {ctrlKey: true, altKey: true})), null);
  // A dead key, or one an input method is composing with.
  assert.equal(keyToken(key('Dead')), null);
  assert.equal(keyToken(key('Process')), null);
});

test('typing anywhere is insert mode, and the rest is normal mode', () => {
  assert.equal(modeOf(null), 'normal');
  assert.equal(modeOf(plain), 'normal');

  for (const target of [composer, input, terminal, editor, frame, dialog])
    assert.equal(modeOf(target), 'insert');

  assert.equal(modeOf(inside('textarea')), 'insert');
  assert.equal(modeOf(inside('[role="textbox"]')), 'insert');
  assert.equal(modeOf(inside('webview')), 'insert');
});

test('what holds the keyboard decides who gets the keys', () => {
  assert.equal(focusKind(plain), 'free');
  assert.equal(focusKind(composer), 'typing');
  assert.equal(focusKind(terminal), 'own');
  assert.equal(focusKind(editor), 'own');
  assert.equal(focusKind(dialog), 'overlay');
  assert.equal(focusKind(inside('[role="menu"]')), 'overlay');

  // A terminal's own field is a textarea: the terminal still comes first.
  assert.equal(
    focusKind({closest: (s: string) => /xterm|textarea/.test(s) && {}}),
    'own',
  );
});

test('nothing is bound in a terminal, an editor, a frame or a dialog', () => {
  for (const target of [terminal, editor, frame, dialog]) {
    assert.deepEqual(contextsFor(target, 'transcript'), []);
    assert.equal(type('C-l', contextsFor(target, null)), 'none');
    assert.equal(type('j', contextsFor(target, null)), 'none');
  }
});

test('letters are text while typing; only pane keys and Escape are commands', () => {
  const inComposer = contextsFor(composer, 'composer');
  assert.deepEqual(inComposer, ['composer', 'anywhere']);

  for (const letter of ['k', 'H', 'L', 'i', 'n', 'y', ':', 'G', 'Space'])
    assert.equal(type(letter, inComposer), 'none');

  // Every letter is typed, `j` too, though it may start `j k`.
  for (const letter of ['j', 'k', 'H', 'L', 'i', 'n', 'y', ':', 'G', 'Space']) {
    const step = press(letter, inComposer, {typing: true})[0];
    assert.ok(step && step.kind !== 'run' && !step.take, letter);
  }

  assert.equal(type('Esc', inComposer), 'mode.normal');
  assert.equal(type('C-k', inComposer), 'pane.up');
  assert.equal(type('C-h', inComposer), 'pane.left');

  // Another field (a rename, the approval card's note) keeps its own Escape.
  const inField = contextsFor(input, 'sidebar');
  assert.deepEqual(inField, ['anywhere']);
  assert.equal(type('Esc', inField), 'none');
  assert.equal(type('j', inField), 'none');
  assert.equal(type('C-l', inField), 'pane.right');
});

test('normal mode has the transcript keys and the keys that work everywhere', () => {
  const contexts = contextsFor(plain, 'transcript');
  assert.deepEqual(contexts, TRANSCRIPT);
  assert.equal(type('j', contexts), 'scroll.down');
  assert.equal(type('k', contexts), 'scroll.up');
  assert.equal(type('C-d', contexts), 'scroll.halfDown');
  assert.equal(type('C-u', contexts), 'scroll.halfUp');
  assert.equal(type('g g', contexts), 'scroll.top');
  assert.equal(type('G', contexts), 'scroll.bottom');
  assert.equal(type('H', contexts), 'thread.previous');
  assert.equal(type('L', contexts), 'thread.next');
  assert.equal(type(':', contexts), 'palette.open');
  assert.equal(type('C-j', contexts), 'pane.down');

  for (const letter of ['i', 'a', 'o', 'A'])
    assert.equal(type(letter, contexts), 'mode.insert');

  // With nothing in focus at all, the keys are the transcript's too.
  assert.deepEqual(contextsFor(null, null), TRANSCRIPT);
  // Escape in normal mode is left to whatever wants it.
  assert.equal(type('Esc', contexts), 'none');
});

test('a card waiting for an answer has a, A and r first, and the transcript keys after', () => {
  const card = inside('[data-nav-card]');
  const contexts = contextsFor(card, 'transcript');
  assert.deepEqual(contexts, ['card', ...TRANSCRIPT]);
  assert.equal(type('a', contexts), 'card.allow');
  assert.equal(type('A', contexts), 'card.always');
  assert.equal(type('r', contexts), 'card.reject');
  // The rest of normal mode is as it was: i and o still start a message, j still scrolls.
  assert.equal(type('i', contexts), 'mode.insert');
  assert.equal(type('o', contexts), 'mode.insert');
  assert.equal(type('j', contexts), 'scroll.down');
  assert.equal(type(':', contexts), 'palette.open');

  // Off the card, a and A start a message and r does nothing.
  assert.equal(type('a', TRANSCRIPT), 'mode.insert');
  assert.equal(type('A', TRANSCRIPT), 'mode.insert');
  assert.equal(type('r', TRANSCRIPT), 'none');
});

test("a card's keys never answer it while typing in its note, or anywhere in insert mode", () => {
  // The note field and the rule checkboxes are fields inside the card.
  const note = {
    closest: (selector: string) =>
      /data-nav-card|input/.test(selector) ? {} : null,
  };

  const contexts = contextsFor(note, 'transcript');
  assert.deepEqual(contexts, ['anywhere']);

  for (const letter of ['a', 'A', 'r']) {
    assert.equal(type(letter, contexts), 'none');
    const step = press(letter, contexts, {typing: true})[0];
    assert.ok(step && step.kind === 'none' && !step.take, letter);
    assert.equal(type(letter, COMPOSER), 'none');
  }
});

test("a card's keys can be remapped in keymap.json like any other", () => {
  const {keymap, problems} = applyKeymapOps([
    {op: 'map', keys: 'y', command: 'card.allow'},
    {op: 'unmap', keys: 'a', command: 'card.allow'},
  ]);

  const contexts = contextsFor(inside('[data-nav-card]'), 'transcript');
  assert.deepEqual(problems, []);
  assert.equal(type('y', contexts, keymap), 'card.allow');
  // Unmapped on the card, a is the transcript's again.
  assert.equal(type('a', contexts, keymap), 'mode.insert');
});

test('the sidebar has its own j, k, gg, G, l and n', () => {
  const contexts = contextsFor(plain, 'sidebar');
  assert.deepEqual(contexts, SIDEBAR);
  assert.equal(type('j', contexts), 'sidebar.down');
  assert.equal(type('k', contexts), 'sidebar.up');
  assert.equal(type('g g', contexts), 'sidebar.first');
  assert.equal(type('G', contexts), 'sidebar.last');
  assert.equal(type('Enter', contexts), 'sidebar.open');
  assert.equal(type('l', contexts), 'sidebar.open');
  assert.equal(type('n', contexts), 'sidebar.newThread');
  assert.equal(type('L', contexts), 'thread.next');
  // The transcript's pages and half pages aren't the sidebar's.
  assert.equal(type('C-d', contexts), 'none');
  assert.equal(type('C-f', contexts), 'none');
  assert.equal(type('C-f', TRANSCRIPT), 'scroll.pageDown');
  assert.equal(type('C-b', TRANSCRIPT), 'scroll.pageUp');
});

test('the panel keeps its own letters and has the keys that work everywhere', () => {
  const contexts = contextsFor(plain, 'panel');
  assert.equal(type('j', contexts), 'none');
  assert.equal(type('C-h', contexts), 'pane.left');
  assert.equal(type('Space Space', contexts), 'palette.open');
});

test('a longer binding waits for its next key', () => {
  assert.deepEqual(matchKeys(DEFAULT_KEYMAP, TRANSCRIPT, '', 'g'), {
    kind: 'pending',
    keys: 'g',
  });

  assert.deepEqual(matchKeys(DEFAULT_KEYMAP, TRANSCRIPT, '', 'Space'), {
    kind: 'pending',
    keys: 'Space',
  });

  assert.deepEqual(matchKeys(DEFAULT_KEYMAP, TRANSCRIPT, 'Space', 'a'), {
    kind: 'pending',
    keys: 'Space a',
  });

  assert.equal(type('Space Space', TRANSCRIPT), 'palette.open');
  assert.equal(type('Space a j', TRANSCRIPT), 'thread.next');
  assert.equal(type('Space a k', TRANSCRIPT), 'thread.previous');
  assert.equal(type('Space a n', TRANSCRIPT), 'thread.new');
  assert.equal(type('Space a a', TRANSCRIPT), 'thread.switch');
  assert.equal(type('Space a l', TRANSCRIPT), 'sidebar.toggle');
  assert.equal(type('Space a l', SIDEBAR), 'sidebar.toggle');
  assert.equal(type('Space f f', TRANSCRIPT), 'file.find');
  assert.equal(type('Space ;', TRANSCRIPT), 'terminal.toggle');
  // A run that leads nowhere ends; its last key doesn't start another.
  assert.equal(type('g j', TRANSCRIPT), 'none');
  assert.equal(type('Space z', TRANSCRIPT), 'none');
});

test('a run started with a taken key takes the keys that follow it, typing keys too', () => {
  const {keymap, problems} = applyKeymapOps([
    {op: 'map', keys: 'C-q a b', command: 'pane.left'},
  ]);

  assert.deepEqual(problems, []);
  const steps = press('C-q a b', COMPOSER, {typing: true, keymap});

  assert.deepEqual(
    steps.map(step => step.kind === 'run' || step.take),
    [true, true, true],
  );

  assert.deepEqual(steps.at(-1), {
    kind: 'run',
    command: 'pane.left',
    untype: '',
    completes: true,
  });
});

test('a key read on its own after a dropped typed run completes nothing', () => {
  // `j` starts `j k` as text; Escape and Ctrl+J then are single keys, left to the composer when nothing wants them.
  assert.deepEqual(press('j Esc', COMPOSER, {typing: true}).at(-1), {
    kind: 'run',
    command: 'mode.normal',
    untype: '',
    completes: false,
  });

  assert.deepEqual(press('j C-j', COMPOSER, {typing: true}).at(-1), {
    kind: 'run',
    command: 'pane.down',
    untype: '',
    completes: false,
  });
});

test('j k typed quickly leaves the composer and takes the j back; slower, both are text', () => {
  const quick = press('j k', COMPOSER, {typing: true});
  assert.deepEqual(quick.at(-1), {
    kind: 'run',
    command: 'mode.normal',
    untype: 'j',
    completes: true,
  });

  assert.equal(typedOut(quick, 'j k'), '');

  const slow = press('j k', COMPOSER, {typing: true, gap: TYPED_RUN_MS + 1});
  assert.deepEqual(slow.at(-1), {kind: 'none', take: false});
  assert.equal(typedOut(slow, 'j k'), 'jk');

  // The window is short: k right at its edge still leaves, and at an unhurried typing pace both letters are text.
  const edge = press('j k', COMPOSER, {typing: true, gap: TYPED_RUN_MS});
  assert.equal(edge.at(-1)?.kind, 'run');
  assert.ok(TYPED_RUN_MS <= 150);
  assert.equal(
    typedOut(press('j k', COMPOSER, {typing: true, gap: 180}), 'j k'),
    'jk',
  );

  // A `j` that ends a run may start the next one.
  const twice = press('j j k', COMPOSER, {typing: true});
  assert.equal(twice.at(-1)?.kind, 'run');
  assert.equal(typedOut(twice, 'j j k'), 'j');

  // `unmap` takes it away like any other binding.
  const {keymap} = applyKeymapOps([{op: 'unmap', keys: 'j k'}]);
  assert.equal(
    typedOut(press('j k', COMPOSER, {typing: true, keymap}), 'j k'),
    'jk',
  );
});

test("a run of the user's in the composer never loses what's typed", () => {
  const {keymap, problems} = applyKeymapOps([
    {op: 'map', keys: 'j j', command: 'mode.normal'},
  ]);

  assert.deepEqual(problems, []);
  const opts = {typing: true, keymap};

  assert.equal(typedOut(press('j a m', COMPOSER, opts), 'j a m'), 'jam');
  assert.equal(typedOut(press('h a j', COMPOSER, opts), 'h a j'), 'haj');
  assert.equal(typedOut(press('a j j', COMPOSER, opts), 'a j j'), 'a');
  assert.equal(press('j j', COMPOSER, opts).at(-1)?.kind, 'run');
});

test('a run under way never takes a key where nothing is bound, as in the palette it opened', () => {
  const started: KeyRun = {keys: 'Space', typed: 0, at: 1000};
  const contexts = contextsFor(dialog, null);

  assert.deepEqual(
    readKey(DEFAULT_KEYMAP, contexts, started, 'a', 1010, true),
    {
      kind: 'none',
      take: false,
    },
  );

  // In normal mode a run that leads nowhere still takes its last key, as in Vim.
  assert.deepEqual(press('g j', TRANSCRIPT).at(-1), {kind: 'none', take: true});
});

test('keys that work while typing must start with Ctrl, or be a run of characters', () => {
  const {keymap, problems} = applyKeymapOps([
    {op: 'map', keys: ';', command: 'pane.left'},
    {op: 'map', keys: 'q', command: 'mode.normal'},
    {op: 'map', keys: 'j Enter', command: 'mode.normal'},
    {op: 'map', keys: 'C-w h', command: 'pane.left'},
    {op: 'map', keys: 'k j', command: 'mode.normal'},
  ]);

  assert.deepEqual(problems, [
    'map ";": ";" is typed in text fields; start it with Ctrl, like "C-;"',
    'map "q": "q" would stop being typed in the composer; use Ctrl, or a run of characters like "j k"',
    'map "j Enter": "j Enter" would stop being typed in the composer; use Ctrl, or a run of characters like "j k"',
  ]);

  assert.deepEqual(keymap['pane.left'].keys, ['C-h', 'C-w h']);
  assert.deepEqual(keymap['mode.normal'].keys, ['Esc', 'j k', 'k j']);
  // Normal mode's own keys are free to be letters.
  assert.deepEqual(
    applyKeymapOps([{op: 'map', keys: ';', command: 'palette.open'}]).problems,
    [],
  );

  // The keys the app comes with keep the same rule, on every platform.
  for (const platform of ['darwin', 'linux', 'win32'] as const)
    for (const [command, binding] of Object.entries(defaultKeymap(platform)))
      for (const keys of binding.keys)
        assert.deepEqual(
          applyKeymapOps([{op: 'map', keys, command}]).problems,
          [],
          `${platform} ${keys}`,
        );
});

test('the hint lists what can follow the keys typed so far', () => {
  assert.deepEqual(hintsFor(DEFAULT_KEYMAP, TRANSCRIPT, ''), []);
  assert.deepEqual(hintsFor(DEFAULT_KEYMAP, TRANSCRIPT, 'g'), [
    {keys: 'g', label: 'Top'},
    {keys: 't', label: 'Next tab'},
    {keys: 'T', label: 'Previous tab'},
  ]);

  assert.deepEqual(hintsFor(DEFAULT_KEYMAP, SIDEBAR, 'g'), [
    {keys: 'g', label: 'First row'},
    {keys: 't', label: 'Next tab'},
    {keys: 'T', label: 'Previous tab'},
  ]);

  const leader = hintsFor(DEFAULT_KEYMAP, TRANSCRIPT, 'Space');
  assert.deepEqual(
    leader.map(hint => hint.keys),
    ['a k', 'a j', 'a n', 'a a', 'a l', 'Space', 'a w', 'f f', ';'],
  );

  assert.deepEqual(hintsFor(DEFAULT_KEYMAP, TRANSCRIPT, 'Space a'), [
    {keys: 'k', label: 'Previous thread'},
    {keys: 'j', label: 'Next thread'},
    {keys: 'n', label: 'New thread'},
    {keys: 'a', label: 'Switch thread'},
    {keys: 'l', label: 'Show or hide the sidebar'},
    {keys: 'w', label: 'New worktree'},
  ]);

  // Nothing follows while typing.
  assert.deepEqual(hintsFor(DEFAULT_KEYMAP, ['composer', 'anywhere'], 'g'), []);

  // A binding in a more specific context shadows a broader one with the same keys, without duplicate entries.
  const {keymap: shadowed} = applyKeymapOps([
    {op: 'map', keys: 'g g', command: 'palette.open'},
  ]);

  assert.deepEqual(hintsFor(shadowed, SIDEBAR, 'g'), [
    {keys: 'g', label: 'First row'},
    {keys: 't', label: 'Next tab'},
    {keys: 'T', label: 'Previous tab'},
  ]);

  assert.deepEqual(hintsFor(shadowed, ['normal', 'anywhere'], 'g'), [
    {keys: 'g', label: 'Command palette'},
    {keys: 't', label: 'Next tab'},
    {keys: 'T', label: 'Previous tab'},
  ]);
});

test("map adds the user's keys to a command, beside its own", () => {
  const {keymap, problems} = applyKeymapOps([
    {op: 'map', keys: ']', command: 'thread.next'},
    {op: 'map', keys: 'Space p', command: 'palette.open'},
    {op: 'map', keys: ']', command: 'thread.next'},
  ]);

  assert.deepEqual(problems, []);
  assert.deepEqual(keymap['thread.next'].keys, ['L', 'Space a j', ']']);
  assert.equal(keymap['thread.next'].when, 'normal');
  assert.equal(type(']', TRANSCRIPT, keymap), 'thread.next');
  assert.equal(type('L', TRANSCRIPT, keymap), 'thread.next');
  assert.equal(type('Space p', TRANSCRIPT, keymap), 'palette.open');
  assert.equal(type('Space Space', TRANSCRIPT, keymap), 'palette.open');
});

test('mapped keys stop running what they ran in the same place, and only there', () => {
  const {keymap} = applyKeymapOps([
    {op: 'map', keys: 'H', command: 'thread.next'},
    {op: 'map', keys: 'j', command: 'scroll.halfDown'},
  ]);

  assert.equal(type('H', TRANSCRIPT, keymap), 'thread.next');
  assert.deepEqual(keymap['thread.previous'].keys, ['Space a k']);
  assert.equal(type('j', TRANSCRIPT, keymap), 'scroll.halfDown');
  assert.deepEqual(keymap['scroll.down'].keys, []);
  // The sidebar's `j` is another place's, and stays.
  assert.equal(type('j', SIDEBAR, keymap), 'sidebar.down');
});

test('a key given to a command of one place keeps its meaning in the others', () => {
  const {keymap, problems} = applyKeymapOps([
    {op: 'map', keys: 'o', command: 'sidebar.open'},
    {op: 'map', keys: ';', command: 'palette.open'},
    {op: 'map', keys: 'C-n', command: 'sidebar.toggle'},
  ]);

  assert.deepEqual(problems, []);
  assert.equal(type('o', SIDEBAR, keymap), 'sidebar.open');
  assert.equal(type('o', TRANSCRIPT, keymap), 'mode.insert');
  assert.equal(type(';', TRANSCRIPT, keymap), 'palette.open');
  // `;` alone is no start of `Space ;`.
  assert.equal(type('Space ;', TRANSCRIPT, keymap), 'terminal.toggle');
  assert.equal(type('C-n', SIDEBAR, keymap), 'sidebar.toggle');
  // Typing in a field, Ctrl+N is still the field's.
  assert.equal(type('C-n', ['composer', 'anywhere'], keymap), 'none');
});

test('unmap takes keys from one command, or from every one', () => {
  const {keymap} = applyKeymapOps([
    {op: 'unmap', keys: 'o', command: 'mode.insert'},
    {op: 'unmap', keys: 'g g'},
    {op: 'unmap', keys: 'not bound'},
  ]);

  assert.equal(type('o', TRANSCRIPT, keymap), 'none');
  assert.equal(type('i', TRANSCRIPT, keymap), 'mode.insert');
  assert.equal(type('n', SIDEBAR, keymap), 'sidebar.newThread');
  assert.equal(type('g g', TRANSCRIPT, keymap), 'none');
  assert.equal(type('g g', SIDEBAR, keymap), 'none');
  assert.equal(type('G', SIDEBAR, keymap), 'sidebar.last');
});

test('calls are applied in order, and one naming no command is skipped and said', () => {
  const {keymap, problems} = applyKeymapOps([
    {op: 'map', keys: ']', command: 'thread.next'},
    {op: 'map', keys: 'x', command: 'thread.nxt'},
    {op: 'unmap', keys: ']'},
    {op: 'unmap', keys: 'L', command: 'nope'},
  ]);

  assert.deepEqual(keymap['thread.next'].keys, ['L', 'Space a j']);
  assert.equal(type('x', TRANSCRIPT, keymap), 'none');

  assert.deepEqual(problems, [
    'map "x": no such command "thread.nxt"',
    'unmap "L": no such command "nope"',
  ]);
});

test('no calls is the default keys, which are never written to', () => {
  assert.deepEqual(applyKeymapOps([]).keymap, DEFAULT_KEYMAP);
  applyKeymapOps([{op: 'unmap', keys: 'L'}]);
  assert.deepEqual(DEFAULT_KEYMAP['thread.next'].keys, ['L', 'Space a j']);

  const linux = defaultKeymap('linux');
  assert.deepEqual(applyKeymapOps([], linux).keymap, linux);
  applyKeymapOps([{op: 'unmap', keys: 'A-h'}], linux);
  assert.deepEqual(linux['pane.left'].keys, ['A-h']);
});

test('macOS keeps the Ctrl keys; Windows and Linux move between panes with Alt and scroll with d, u, f and b', () => {
  assert.equal(defaultKeymap('darwin'), DEFAULT_KEYMAP);

  for (const platform of ['linux', 'win32'] as const) {
    const keymap = defaultKeymap(platform);
    assert.equal(type('A-h', COMPOSER, keymap), 'pane.left', platform);
    assert.equal(type('A-j', TRANSCRIPT, keymap), 'pane.down', platform);
    assert.equal(type('A-k', SIDEBAR, keymap), 'pane.up', platform);
    assert.equal(type('A-l', ['anywhere'], keymap), 'pane.right', platform);
    assert.equal(type('d', TRANSCRIPT, keymap), 'scroll.halfDown', platform);
    assert.equal(type('u', TRANSCRIPT, keymap), 'scroll.halfUp', platform);
    assert.equal(type('f', TRANSCRIPT, keymap), 'scroll.pageDown', platform);
    assert.equal(type('b', TRANSCRIPT, keymap), 'scroll.pageUp', platform);
    // The Ctrl keys are the app's there, and no longer the navigation's.
    for (const ctrl of ['C-h', 'C-k', 'C-l', 'C-d', 'C-f'])
      assert.equal(
        type(ctrl, TRANSCRIPT, keymap),
        'none',
        `${platform} ${ctrl}`,
      );
    // Letters are still text in the composer, and the sidebar keeps its own.
    assert.equal(type('d', COMPOSER, keymap), 'none', platform);
    assert.equal(type('d', SIDEBAR, keymap), 'none', platform);

    // Only the keys differ: the rest of each binding, and every other command, are macOS's.
    for (const [id, binding] of Object.entries(keymap)) {
      const mac = DEFAULT_KEYMAP[id as keyof typeof DEFAULT_KEYMAP];
      assert.equal(binding.when, mac.when, id);
      assert.equal(binding.label, mac.label, id);
      assert.ok(binding.keys.length > 0, `${platform} ${id} has no keys`);
    }
  }
});

test('panes are found by direction, the panel on the right', () => {
  const layout = {sidebar: true, composer: true, panel: 'right'} as const;
  assert.equal(neighbour('transcript', 'left', layout), 'sidebar');
  assert.equal(neighbour('transcript', 'down', layout), 'composer');
  assert.equal(neighbour('transcript', 'right', layout), 'panel');
  assert.equal(neighbour('transcript', 'up', layout), null);
  assert.equal(neighbour('composer', 'up', layout), 'transcript');
  assert.equal(neighbour('composer', 'left', layout), 'sidebar');
  assert.equal(neighbour('composer', 'right', layout), 'panel');
  assert.equal(neighbour('composer', 'down', layout), null);
  assert.equal(neighbour('sidebar', 'right', layout), 'transcript');
  assert.equal(neighbour('sidebar', 'left', layout), null);
  assert.equal(neighbour('panel', 'left', layout), 'transcript');
  assert.equal(neighbour('panel', 'right', layout), null);
});

test('panes are found by direction, the panel along the bottom', () => {
  const layout = {sidebar: true, composer: true, panel: 'bottom'} as const;
  assert.equal(neighbour('transcript', 'right', layout), null);
  assert.equal(neighbour('transcript', 'down', layout), 'composer');
  assert.equal(neighbour('composer', 'down', layout), 'panel');
  assert.equal(neighbour('panel', 'up', layout), 'composer');
  assert.equal(neighbour('panel', 'left', layout), 'sidebar');

  // A thread that can't be written to has no composer between them.
  const readOnly = {...layout, composer: false};
  assert.equal(neighbour('transcript', 'down', readOnly), 'panel');
  assert.equal(neighbour('panel', 'up', readOnly), 'transcript');
});

test('what is not on screen is not a neighbour', () => {
  const bare = {sidebar: false, composer: false, panel: null};
  assert.equal(neighbour('transcript', 'left', bare), null);
  assert.equal(neighbour('transcript', 'down', bare), null);
  assert.equal(neighbour('transcript', 'right', bare), null);
});

test("the app's own Ctrl chords are never taken: off a Mac, Ctrl+F finds and Ctrl+K opens the palette", () => {
  const ctrl = (k: string) => ({
    key: k,
    code: `Key${k.toUpperCase()}`,
    ctrlKey: true,
    metaKey: false,
    altKey: false,
    shiftKey: false,
  });

  for (const mac of [true, false]) {
    const env = {mac, local: true};
    assert.equal(isAppChord(ctrl('f'), env), !mac, `C-f, mac ${mac}`);
    // The default pane keys are free on a Mac; elsewhere Ctrl+K is the app's, and wins.
    assert.equal(isAppChord(ctrl('h'), env), false, `C-h, mac ${mac}`);
    assert.equal(isAppChord(ctrl('j'), env), false, `C-j, mac ${mac}`);
    assert.equal(isAppChord(ctrl('k'), env), !mac, `C-k, mac ${mac}`);
    assert.equal(isAppChord(ctrl('u'), env), false, `C-u, mac ${mac}`);
    assert.equal(isAppChord({...ctrl('f'), ctrlKey: false}, env), false);
    // Alt chords too: Alt+W closes a tab on the web; Alt+h/j/k/l are free.
    const alt = (k: string) => ({...ctrl(k), ctrlKey: false, altKey: true});
    assert.equal(isAppChord(alt('w'), {mac, local: false}), true);
    assert.equal(isAppChord(alt('h'), {mac, local: false}), false);
    assert.equal(isAppChord(alt('l'), env), false);
  }
});

test('the region a key is pressed in is read from the element and its ancestors, never from the layout', () => {
  // Stand-ins with no getBoundingClientRect: reading the layout would throw.
  const within = (...markers: string[]) => ({
    closest: (selector: string) =>
      markers.some(m => selector.includes(m))
        ? within(...markers.slice(1))
        : null,
  });

  assert.equal(regionOf(null), null);
  assert.equal(regionOf(within('data-composer-input')), 'composer');
  assert.equal(regionOf(within('data-chrome="sidebar"')), 'sidebar');
  // An artefact's own sidebar, inside a pane, isn't the app's.
  assert.equal(
    regionOf(
      within('data-chrome="sidebar"', 'data-pane-content', 'transcript'),
    ),
    'transcript',
  );

  assert.equal(regionOf(within('"panel"')), 'panel');
  assert.equal(regionOf(within('"transcript"')), 'transcript');
  assert.equal(regionOf(plain), null);
});

test("a key taken for a command reaches none of the window's other listeners", () => {
  // As on the window: Vim's listener and find's, both in the capture phase on the same target.
  const window = new EventTarget();
  const heard: string[] = [];

  window.addEventListener('keydown', e => takeKey(e), true);
  window.addEventListener('keydown', () => heard.push('find'), true);
  window.addEventListener('keydown', () => heard.push('page'));

  const e = new Event('keydown', {cancelable: true});
  window.dispatchEvent(e);

  assert.deepEqual(heard, []);
  assert.equal(e.defaultPrevented, true);
});

test('Vim mode leaves keys to Settings → Shortcuts while it records them, and to an open menu', () => {
  const press = (k: string, mods: Partial<KeyboardEvent> = {}) => ({
    ...key(k),
    isComposing: false,
    keyCode: 0,
    defaultPrevented: false,
    ...mods,
  });

  const env = {mac: true, local: true, recording: false, menuOpen: false};

  for (const k of [':', 'H', 'L', ' ', 'j']) {
    assert.equal(gateKey(press(k), env), 'read', k);
    assert.equal(gateKey(press(k), {...env, recording: true}), 'theirs', k);
    assert.equal(gateKey(press(k), {...env, menuOpen: true}), 'theirs', k);
  }

  // Recording takes even a key an input method is composing with.
  assert.equal(
    gateKey(press('j', {isComposing: true}), {...env, recording: true}),
    'theirs',
  );

  assert.equal(gateKey(press('j', {isComposing: true}), env), 'leave');
  assert.equal(gateKey({...press('j'), keyCode: 229}, env), 'leave');
  assert.equal(gateKey({...press('j'), defaultPrevented: true}, env), 'theirs');
  assert.equal(gateKey(press('Shift'), env), 'leave');
  assert.equal(gateKey(press('n', {metaKey: true}), env), 'leave');
  assert.equal(gateKey(press('f', {ctrlKey: true}), env), 'read');

  // While push-to-talk listens, Space is its key, not the start of the Space menu; other keys are still read.
  const talking = {...env, pushToTalk: true};
  const space = {code: 'Space'};

  assert.equal(gateKey(press(' ', space), env), 'read');
  assert.equal(gateKey(press(' ', space), talking), 'theirs');
  assert.equal(
    gateKey(press(' ', {...space, shiftKey: true}), talking),
    'theirs',
  );

  assert.equal(gateKey(press('j', {code: 'KeyJ'}), talking), 'read');
});

test("the app's own shortcuts end what Vim mode had under way, whether or not their listener ran first", () => {
  const press = (k: string, mods: Partial<KeyboardEvent> = {}) => ({
    ...key(k),
    isComposing: false,
    keyCode: 0,
    defaultPrevented: false,
    ...mods,
  });

  const off = {mac: false, local: true, recording: false, menuOpen: false};

  // Ctrl+F (find), Ctrl+K (palette), Ctrl+N (new thread) off a Mac, and Alt+N on the web.
  assert.equal(gateKey(press('f', {ctrlKey: true}), off), 'theirs');
  assert.equal(gateKey(press('k', {ctrlKey: true}), off), 'theirs');
  assert.equal(gateKey(press('n', {ctrlKey: true}), off), 'theirs');
  assert.equal(
    gateKey(press('n', {altKey: true, code: 'KeyN'}), {...off, local: false}),
    'theirs',
  );

  // Cmd+N on a Mac, taken by a listener before Vim mode's.
  assert.equal(
    gateKey(press('n', {metaKey: true, defaultPrevented: true}), {
      ...off,
      mac: true,
    }),
    'theirs',
  );

  // Vim's own chords are still read.
  assert.equal(gateKey(press('h', {altKey: true}), off), 'read');
});

test("on a Mac a field keeps the Ctrl keys it edits text with, so Ctrl+H and Ctrl+K don't move panes from it", () => {
  const mac = {mac: true, typing: true};
  for (const token of ['C-h', 'C-k', 'C-a', 'C-e'])
    assert.equal(keepsForText(token, mac), true, token);
  // Ctrl+J and Ctrl+L edit nothing, so they still move panes while typing.
  assert.equal(keepsForText('C-j', mac), false);
  assert.equal(keepsForText('C-l', mac), false);
  // Out of a field, and on Windows and Linux (Alt moves panes there), Vim mode reads them as before.
  assert.equal(keepsForText('C-h', {mac: true, typing: false}), false);
  assert.equal(keepsForText('C-h', {mac: false, typing: true}), false);

  // Typing `j` (which starts the `j k` run) then pressing Ctrl+H must still stay in the field on macOS,
  // both within TYPED_RUN_MS and after it expires.
  const afterJ = readKey(
    DEFAULT_KEYMAP,
    COMPOSER,
    NO_RUN,
    'j',
    1000,
    true,
    true,
  );

  assert.equal(afterJ.kind, 'pending');
  assert.deepEqual(
    readKey(DEFAULT_KEYMAP, COMPOSER, afterJ.run, 'C-h', 1050, true, true),
    {kind: 'none', take: false},
  );

  assert.deepEqual(
    readKey(
      DEFAULT_KEYMAP,
      COMPOSER,
      afterJ.run,
      'C-h',
      1000 + TYPED_RUN_MS + 50,
      true,
      true,
    ),
    {kind: 'none', take: false},
  );

  // Outside a text field on macOS, Ctrl+H still moves panes.
  assert.equal(
    readKey(DEFAULT_KEYMAP, TRANSCRIPT, NO_RUN, 'C-h', 1000, false, true).kind,
    'run',
  );
});

test('off a Mac, letting go of Alt after Vim mode took a chord with it is kept from the menu bar', () => {
  const alt = {key: 'Alt'};
  assert.equal(isAltAfterChord(alt, true, false), true);
  // Alt pressed and released alone still opens the menu bar, as with Vim mode off; a Mac has none.
  assert.equal(isAltAfterChord(alt, false, false), false);
  assert.equal(isAltAfterChord(alt, true, true), false);
  assert.equal(isAltAfterChord({key: 'h'}, true, false), false);

  const taken = {key: 'h', altKey: true, defaultPrevented: true};
  assert.equal(tookAltChord(taken), true);
  assert.equal(tookAltChord({...taken, defaultPrevented: false}), false);
  assert.equal(tookAltChord({...taken, key: 'Alt'}), false);
});

test('keys are read as Vim writes them, and as their own names', () => {
  const cases: [string, string][] = [
    ['<C-n>', 'C-n'],
    ['C-N', 'C-n'],
    ['<c-n>', 'C-n'],
    ['Ctrl-n', 'C-n'],
    ['Ctrl+Shift+K', 'C-S-k'],
    ['<M-h>', 'A-h'],
    ['<leader>ff', 'Space f f'],
    ['<leader>p', 'Space p'],
    ['<Space>a<CR>', 'Space a Enter'],
    ['gt', 'g t'],
    ['gT', 'g T'],
    ['jk', 'j k'],
    ['Escape', 'Esc'],
    ['<esc>', 'Esc'],
    ['PageDown', 'PageDown'],
    ['f5', 'F5'],
    ['<S-h>', 'H'],
    ['C--', 'C--'],
    ['<C-w>h', 'C-w h'],
    ['<lt>', '<'],
    ['<', '<'],
    ['-', '-'],
    ['C-Space', 'C-Space'],
    ['é', 'é'],
    ['Pause', 'Pause'],
    ['<C-contextmenu>', 'C-ContextMenu'],
    ['C-!', 'C-!'],
    ['<C-S-!>', 'C-!'],
    ['C-S-Enter', 'C-S-Enter'],
  ];

  for (const [written, keys] of cases)
    assert.deepEqual(readKeys(written), {keys}, written);

  for (const wrong of [
    'Spcae',
    '<D-k>',
    'Cmd-k',
    '<C-A-k>',
    '<S-Tab>',
    '<S-1>',
    '<C-S-1>',
    'A-S-/',
    '<nope>x',
  ])
    assert.ok('problem' in readKeys(wrong), wrong);

  // Every key the app comes with is read as itself.
  for (const platform of ['darwin', 'linux', 'win32'] as const)
    for (const {keys} of Object.values(defaultKeymap(platform)))
      for (const key of keys) assert.deepEqual(readKeys(key), {keys: key});
});

test("Vim's way of writing keys binds and unbinds them", () => {
  const {keymap, problems} = applyKeymapOps([
    {op: 'map', keys: '<C-n>', command: 'sidebar.toggle'},
    {op: 'map', keys: '<leader>p', command: 'palette.open'},
    {op: 'unmap', keys: 'gg', command: 'scroll.top'},
    {op: 'map', keys: 'Spcae x', command: 'palette.open'},
  ]);

  assert.equal(type('C-n', TRANSCRIPT, keymap), 'sidebar.toggle');
  assert.equal(type('Space p', TRANSCRIPT, keymap), 'palette.open');
  assert.equal(type('g g', TRANSCRIPT, keymap), 'none');
  assert.equal(problems.length, 1);
  assert.match(problems[0]!, /^map "Spcae x": "Spcae" is no key/);
});

test('keys that would never run their command are said, with how to free them', () => {
  const taken = applyKeymapOps([
    {op: 'map', keys: 'j', command: 'thread.next'},
    {op: 'map', keys: 'j x', command: 'thread.new'},
  ]);

  assert.deepEqual(taken.problems, [
    'map "j": "j" runs scroll.down first; unmap it there: {"keys": "j", "command": "scroll.down"}',
    'map "j x": "j" runs scroll.down first; unmap it there: {"keys": "j", "command": "scroll.down"}',
  ]);

  // Freed as it says, the key runs what it was given.
  const freed = applyKeymapOps([
    {op: 'unmap', keys: 'j', command: 'scroll.down'},
    {op: 'map', keys: 'j', command: 'thread.next'},
  ]);

  assert.deepEqual(freed.problems, []);
  assert.equal(type('j', TRANSCRIPT, freed.keymap), 'thread.next');

  // The sidebar's own meaning of a key is how it works, not a mistake.
  assert.deepEqual(
    applyKeymapOps([{op: 'map', keys: 'n', command: 'thread.new'}]).problems,
    [],
  );
});

test("keys that never arrive where the app runs are said: the app's own, and Option's on a Mac", () => {
  const ops = (keys: string, command: string) => [
    {op: 'map' as const, keys, command},
  ];

  const mac = {mac: true, local: true};
  const other = {mac: false, local: true};
  const on = (keys: string, command: string, env: typeof mac) =>
    applyKeymapOps(
      ops(keys, command),
      defaultKeymap(env.mac ? 'darwin' : 'linux'),
      env,
    ).problems;

  assert.match(
    on('C-k', 'pane.up', other)[0] ?? '',
    /^map "C-k": "C-k" is the app's own key here \(/,
  );

  // The key left of the 1, with Shift or not, is the terminal's on every platform.
  for (const env of [mac, other])
    for (const keys of ['C-`', 'C-~'])
      assert.match(on(keys, 'pane.up', env)[0] ?? '', /app's own key/, keys);

  assert.deepEqual(on('C-;', 'pane.up', other), []);
  assert.deepEqual(on('C-k', 'pane.up', mac), []);
  assert.match(on('A-x', 'pane.up', mac)[0] ?? '', /Option types/);
  assert.deepEqual(on('A-x', 'pane.up', other), []);
  assert.match(on('C-e', 'mode.normal', mac)[0] ?? '', /edits text on a Mac/);

  // None of the keys the app comes with is ever said.
  for (const platform of ['darwin', 'linux', 'win32'] as const) {
    const keymap = defaultKeymap(platform);
    for (const [command, {keys}] of Object.entries(keymap))
      for (const key of keys)
        assert.deepEqual(
          applyKeymapOps(ops(key, command), keymap, {
            mac: platform === 'darwin',
            local: true,
          }).problems,
          [],
          `${platform} ${key}`,
        );
  }
});

test("a mod's command takes keys in normal mode alone, under the mod's own title", () => {
  const id = 'mod:rig-panel/refresh';
  const {keymap, problems} = applyKeymapOps([
    {op: 'map', keys: '<leader>mr', command: id},
    {op: 'map', keys: 'a', command: id},
    {op: 'map', keys: 'x', command: 'mod:rig-panel'},
  ]);

  assert.deepEqual(problems, [
    'map "x": "mod:rig-panel" names no mod\'s command; write it as "mod:<mod>/<command>"',
  ]);

  assert.equal(type('Space m r', TRANSCRIPT, keymap), id);
  assert.equal(type('Space m r', SIDEBAR, keymap), id);
  assert.equal(type('Space m r', COMPOSER, keymap), 'none');
  // On a card waiting for an answer, `a` still allows: a mod never gets in front of it.
  const card = contextsFor(inside('[data-nav-card]'), 'transcript');
  assert.equal(type('a', card, keymap), 'card.allow');
  assert.equal(type('a', TRANSCRIPT, keymap), id);

  const hint = (title?: string) =>
    hintsFor(keymap, TRANSCRIPT, 'Space m', () => title);

  assert.deepEqual(hint('Refresh rig'), [{keys: 'r', label: 'Refresh rig'}]);
  assert.deepEqual(hint(), [{keys: 'r', label: 'rig-panel/refresh'}]);
  // Taken away again like any other.
  assert.equal(
    type(
      'x',
      TRANSCRIPT,
      applyKeymapOps([
        {op: 'map', keys: 'x', command: id},
        {op: 'unmap', keys: 'x'},
      ]).keymap,
    ),
    'none',
  );
});
