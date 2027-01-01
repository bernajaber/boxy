import type {
  TerminalKeyAction,
  TerminalKeyBinding,
  TerminalKeyModifier,
} from '@n8n-werk/protocol/host-api/types';

export type {TerminalKeyAction, TerminalKeyBinding, TerminalKeyModifier};

export type TerminalKeySource = 'sync' | 'natural' | 'standard' | 'custom';

export const MOD_ORDER: readonly TerminalKeyModifier[] = [
  'ctrl',
  'alt',
  'shift',
  'meta',
];

const VALID_MODS = new Set<string>(MOD_ORDER);
const VALID_ACTIONS = new Set<string>(['escape', 'hex', 'text', 'ignore']);
const MAX_BINDINGS = 128;

/** Standard macOS Natural Text Editing bindings (same defaults as iTerm2's preset). */
export const NATURAL_TEXT_EDITING_BINDINGS: readonly TerminalKeyBinding[] = [
  {
    id: 'natural-word-left',
    key: 'ArrowLeft',
    mods: ['alt'],
    action: 'escape',
    value: 'b',
    label: 'Word left',
  },
  {
    id: 'natural-word-right',
    key: 'ArrowRight',
    mods: ['alt'],
    action: 'escape',
    value: 'f',
    label: 'Word right',
  },
  {
    id: 'natural-line-start',
    key: 'ArrowLeft',
    mods: ['meta'],
    action: 'hex',
    value: '0x01',
    label: 'Start of line',
  },
  {
    id: 'natural-line-end',
    key: 'ArrowRight',
    mods: ['meta'],
    action: 'hex',
    value: '0x05',
    label: 'End of line',
  },
  {
    id: 'natural-delete-word-back',
    key: 'Backspace',
    mods: ['alt'],
    action: 'hex',
    value: '0x1b 0x7f',
    label: 'Delete word backward',
  },
  {
    id: 'natural-delete-line-start',
    key: 'Backspace',
    mods: ['meta'],
    action: 'hex',
    value: '0x15',
    label: 'Delete to start of line',
  },
  {
    id: 'natural-delete-word-fwd',
    key: 'Delete',
    mods: ['alt'],
    action: 'escape',
    value: 'd',
    label: 'Delete word forward',
  },
];

export function normalizeMods(mods: readonly string[]): TerminalKeyModifier[] {
  const set = new Set<TerminalKeyModifier>();

  for (const mod of mods) {
    if (VALID_MODS.has(mod)) set.add(mod as TerminalKeyModifier);
  }

  return MOD_ORDER.filter(m => set.has(m));
}

export function comboSignature(combo: {
  key: string;
  mods: readonly TerminalKeyModifier[];
}): string {
  const mods = normalizeMods(combo.mods).join('+');
  const key =
    combo.key.length === 1 ? combo.key.toLowerCase() : combo.key.toLowerCase();

  return mods ? `${mods}+${key}` : key;
}

export function sameKeyCombo(
  a: {key: string; mods: readonly TerminalKeyModifier[]},
  b: {key: string; mods: readonly TerminalKeyModifier[]},
): boolean {
  return comboSignature(a) === comboSignature(b);
}

export function normalizeTerminalKeyBindings(
  raw: unknown,
): TerminalKeyBinding[] {
  if (!Array.isArray(raw)) return [];

  const byCombo = new Map<string, TerminalKeyBinding>();

  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;

    const rawKey = typeof rec.key === 'string' ? rec.key : '';
    const key = rawKey === ' ' ? ' ' : rawKey.trim();
    if (!key || key.length > 32) continue;

    const action =
      typeof rec.action === 'string' && VALID_ACTIONS.has(rec.action)
        ? (rec.action as TerminalKeyAction)
        : null;

    if (!action) continue;

    const mods = Array.isArray(rec.mods)
      ? normalizeMods(
          rec.mods.filter((m): m is string => typeof m === 'string'),
        )
      : [];

    const value =
      action === 'ignore'
        ? ''
        : typeof rec.value === 'string'
          ? rec.value.slice(0, 512)
          : '';

    if (action !== 'ignore' && !value) continue;

    const id =
      typeof rec.id === 'string' && rec.id.trim()
        ? rec.id.trim().slice(0, 96)
        : `key-${comboSignature({key, mods})}`;

    const binding: TerminalKeyBinding = {
      id,
      key: key === 'Space' ? ' ' : key,
      mods,
      action,
      value,
    };

    if (typeof rec.code === 'string' && rec.code.trim()) {
      binding.code = rec.code.trim().slice(0, 32);
    }

    if (typeof rec.label === 'string' && rec.label.trim()) {
      binding.label = rec.label.trim().slice(0, 120);
    }

    if (typeof rec.origin === 'string' && rec.origin.trim()) {
      binding.origin = rec.origin.trim().slice(0, 48);
    }

    // Last entry for the same combo wins (e.g. profile overrides global).
    const sig = comboSignature(binding);
    if (!byCombo.has(sig) && byCombo.size >= MAX_BINDINGS) continue;
    byCombo.delete(sig);
    byCombo.set(sig, binding);
  }

  return Array.from(byCombo.values());
}

export function keyBindingsEqual(
  a: readonly TerminalKeyBinding[],
  b: readonly TerminalKeyBinding[],
): boolean {
  if (a.length !== b.length) return false;

  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if (!x || !y) return false;

    if (
      x.key !== y.key ||
      x.code !== y.code ||
      x.action !== y.action ||
      x.value !== y.value ||
      x.label !== y.label ||
      x.origin !== y.origin ||
      x.mods.length !== y.mods.length ||
      x.mods.some((m, j) => m !== y.mods[j])
    ) {
      return false;
    }
  }

  return true;
}

const KEY_ALIASES: Record<string, string> = {
  left: 'ArrowLeft',
  arrowleft: 'ArrowLeft',
  right: 'ArrowRight',
  arrowright: 'ArrowRight',
  up: 'ArrowUp',
  arrowup: 'ArrowUp',
  down: 'ArrowDown',
  arrowdown: 'ArrowDown',
  enter: 'Enter',
  return: 'Enter',
  cr: 'Enter',
  backspace: 'Backspace',
  back: 'Backspace',
  bs: 'Backspace',
  delete: 'Delete',
  del: 'Delete',
  forwarddelete: 'Delete',
  esc: 'Escape',
  escape: 'Escape',
  tab: 'Tab',
  space: ' ',
  home: 'Home',
  end: 'End',
  pageup: 'PageUp',
  page_up: 'PageUp',
  pgup: 'PageUp',
  pagedown: 'PageDown',
  page_down: 'PageDown',
  pgdn: 'PageDown',
  insert: 'Insert',
  plus: '+',
  minus: '-',
  equal: '=',
  comma: ',',
  period: '.',
  slash: '/',
  backslash: '\\',
  semicolon: ';',
  quote: "'",
  backquote: '`',
  grave: '`',
  bracketleft: '[',
  lbracket: '[',
  bracketright: ']',
  rbracket: ']',
};

const MOD_ALIASES: Record<string, TerminalKeyModifier> = {
  ctrl: 'ctrl',
  control: 'ctrl',
  alt: 'alt',
  opt: 'alt',
  option: 'alt',
  meta: 'alt', // in kitty/Ghostty/WezTerm/etc. "alt"/"opt"; "super"/"cmd" is meta
  shift: 'shift',
  super: 'meta',
  cmd: 'meta',
  command: 'meta',
  win: 'meta',
  gui: 'meta',
};

/**
 * Parse a key combination written in terminal config syntax (e.g. `super+left`, `ctrl+shift+enter`,
 * `alt+backspace`, `cmd+k`) into a normalized `{key, mods}`.
 */
export function parseTerminalKeyCombo(
  raw: string,
  options: {metaIsCommand?: boolean} = {},
): {key: string; mods: TerminalKeyModifier[]} | null {
  const cleaned = raw.trim();
  if (!cleaned) return null;

  // Support Ghostty/kitty/WezTerm/VS Code separators (+ or - when not a lone "-"),
  // including trailing "+" (e.g. "ctrl++") or "-" (e.g. "cmd--").
  let parts: string[];

  if (cleaned.includes('+')) {
    if (cleaned.endsWith('++')) {
      parts = [
        ...cleaned
          .slice(0, -2)
          .split('+')
          .map(p => p.trim()),
        '+',
      ];
    } else {
      parts = cleaned.split('+').map(p => p.trim());
    }
  } else if (cleaned.includes('-') && cleaned.length > 1) {
    if (cleaned.endsWith('--')) {
      parts = [
        ...cleaned
          .slice(0, -2)
          .split('-')
          .map(p => p.trim()),
        '-',
      ];
    } else {
      parts = cleaned.split('-').map(p => p.trim());
    }
  } else {
    parts = [cleaned];
  }

  if (parts.some(p => !p)) return null;

  const keyToken = parts[parts.length - 1];
  if (!keyToken) return null;

  const mods: TerminalKeyModifier[] = [];

  for (let i = 0; i < parts.length - 1; i++) {
    const token = parts[i]?.toLowerCase() ?? '';

    if (token === 'meta' && options.metaIsCommand) {
      mods.push('meta');
      continue;
    }

    const mapped = MOD_ALIASES[token];
    if (!mapped) return null;
    mods.push(mapped);
  }

  const normalizedKey = normalizeKeyName(keyToken);
  if (!normalizedKey) return null;

  return {key: normalizedKey, mods: normalizeMods(mods)};
}

export function normalizeKeyName(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const lower = trimmed.toLowerCase();
  if (lower in KEY_ALIASES) return KEY_ALIASES[lower] ?? null;

  if (/^f([1-9]|1[0-9]|2[0-4])$/i.test(trimmed)) {
    return trimmed.toUpperCase();
  }

  if (trimmed.length === 1) {
    return /[A-Z]/.test(trimmed) ? trimmed.toLowerCase() : trimmed;
  }

  return null;
}

/** Decode backslash escapes in a text/escape payload (\xNN, \uNNNN, \u{NNNN}, \e, \n, \r, \t, \\). */
export function decodeEscapedText(input: string): string {
  let out = '';

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];

    if (ch !== '\\' || i + 1 >= input.length) {
      out += ch;
      continue;
    }

    const next = input[i + 1];

    switch (next) {
      case 'n':
        out += '\n';
        i++;
        break;
      case 'r':
        out += '\r';
        i++;
        break;
      case 't':
        out += '\t';
        i++;
        break;
      case 'e':
      case 'E':
        out += '\x1b';
        i++;
        break;
      case 'b':
        out += '\b';
        i++;
        break;
      case 'f':
        out += '\f';
        i++;
        break;
      case '0':
        out += '\0';
        i++;
        break;
      case '\\':
        out += '\\';
        i++;
        break;

      case 'x': {
        const hex = input.slice(i + 2, i + 4);

        if (/^[0-9a-f]{2}$/i.test(hex)) {
          out += String.fromCharCode(Number.parseInt(hex, 16));
          i += 3;
        } else {
          out += ch;
        }

        break;
      }

      case 'u': {
        if (input[i + 2] === '{') {
          const end = input.indexOf('}', i + 3);
          const hex = end > i + 3 ? input.slice(i + 3, end) : '';

          if (/^[0-9a-f]{1,6}$/i.test(hex)) {
            const cp = Number.parseInt(hex, 16);

            if (cp <= 0x10ffff) {
              out += String.fromCodePoint(cp);
              i = end;
              break;
            }
          }
        } else {
          const hex = input.slice(i + 2, i + 6);

          if (/^[0-9a-f]{4}$/i.test(hex)) {
            out += String.fromCharCode(Number.parseInt(hex, 16));
            i += 5;
            break;
          }
        }

        out += ch;
        break;
      }

      default:
        out += ch;
        break;
    }
  }

  return out;
}

export function parseHexBytes(
  value: string,
): {ok: true; bytes: number[]} | {ok: false; error: string} {
  const tokens = value
    .trim()
    .split(/[\s,]+/)
    .filter(Boolean);

  if (tokens.length === 0) {
    return {
      ok: false,
      error: 'Enter one or more hex bytes (e.g. 0x1b 0x62).',
    };
  }

  const bytes: number[] = [];

  for (const tok of tokens) {
    const clean = tok.replace(/^0x/i, '');

    if (!/^[0-9a-f]{1,2}$/i.test(clean)) {
      return {ok: false, error: `Invalid hex byte "${tok}".`};
    }

    bytes.push(Number.parseInt(clean, 16));
  }

  return {ok: true, bytes};
}

/** Encode a binding into the exact string to write to the PTY. Returns null if the payload is invalid. */
export function encodeTerminalKeyBinding(
  binding: Pick<TerminalKeyBinding, 'action' | 'value'>,
): string | null {
  if (binding.action === 'ignore') return '';

  if (binding.action === 'escape') {
    if (!binding.value) return null;

    return '\x1b' + decodeEscapedText(binding.value);
  }

  if (binding.action === 'hex') {
    const parsed = parseHexBytes(binding.value);
    if (!parsed.ok) return null;

    if (parsed.bytes.some(b => b >= 0x80)) {
      try {
        return new TextDecoder('utf-8', {fatal: true}).decode(
          new Uint8Array(parsed.bytes),
        );
      } catch {
        // Non-UTF-8 raw byte (e.g. 8-bit CSI 0x9b): best-effort code unit fallback.
      }
    }

    return String.fromCharCode(...parsed.bytes);
  }

  if (!binding.value) return null;

  return decodeEscapedText(binding.value);
}

export function previewTerminalKeyBinding(
  action: TerminalKeyAction,
  value: string,
): {ok: true; text: string} | {ok: false; error: string} {
  if (action === 'ignore') {
    return {ok: true, text: 'Swallows key; nothing sent to shell'};
  }

  if (action === 'escape') {
    if (!value)
      return {ok: false, error: 'Enter characters to send after ESC.'};
    const decoded = decodeEscapedText(value);
    const hex = Array.from(decoded)
      .map(ch => '0x' + ch.charCodeAt(0).toString(16).padStart(2, '0'))
      .join(' ');

    return {ok: true, text: `ESC ${value}  (0x1b ${hex})`};
  }

  if (action === 'hex') {
    const res = parseHexBytes(value);
    if (!res.ok) return res;

    return {
      ok: true,
      text: res.bytes
        .map(n => '0x' + n.toString(16).padStart(2, '0'))
        .join(' '),
    };
  }

  if (!value) {
    return {
      ok: false,
      error: 'Enter text or escape sequences (e.g. \\x1b\\r).',
    };
  }

  return {ok: true, text: `Writes "${value}"`};
}

export interface KeyConflict {
  label: string;
  scope: 'window' | 'app' | 'terminal' | 'duplicate';
}

function primaryMod(mac: boolean): TerminalKeyModifier {
  return mac ? 'meta' : 'ctrl';
}

/**
 * Check whether a binding collides with an Electron main-process window shortcut
 * (`Cmd/Ctrl+W/N/T/,`, `Ctrl+Tab`, `Cmd/Ctrl+1..9`, `Cmd+[ / ]` on macOS, `Alt+Left / Right` elsewhere). These are
 * always skipped at runtime.
 */
export function findWindowReservation(
  combo: {key: string; mods: readonly TerminalKeyModifier[]},
  mac: boolean,
  local = true,
): string | null {
  const mods = normalizeMods(combo.mods);
  const mod = primaryMod(mac);
  const lower = combo.key.toLowerCase();

  if (mods.length === 1 && mods[0] === mod) {
    if (lower === 'w') return 'Close tab';
    if (lower === 'n') return 'New thread';
    if (lower === 't') return 'New tab';
    if (lower === ',') return 'Settings';
    if (/^[1-9]$/.test(lower)) return `Switch workspace ${lower}`;
    if (local && mac && lower === '[') return 'Back';
    if (local && mac && lower === ']') return 'Forward';
  }

  if (
    lower === 'tab' &&
    mods.includes('ctrl') &&
    !mods.includes('alt') &&
    !mods.includes('meta')
  ) {
    return 'Switch tab';
  }

  if (
    mods.length === 2 &&
    mods.includes(mod) &&
    mods.includes('shift') &&
    (lower === '[' || lower === ']' || lower === '{' || lower === '}')
  ) {
    return lower === '[' || lower === '{' ? 'Previous tab' : 'Next tab';
  }

  if (local && !mac && mods.length === 1 && mods[0] === 'alt') {
    if (lower === 'arrowleft') return 'Back';
    if (lower === 'arrowright') return 'Forward';
  }

  return null;
}

export function findTerminalKeyConflict(
  combo: {key: string; mods: readonly TerminalKeyModifier[]},
  existing: readonly TerminalKeyBinding[],
  editingId: string | null,
  mac: boolean,
  local = true,
): KeyConflict | null {
  const reserved = findWindowReservation(combo, mac, local);
  if (reserved) return {label: reserved, scope: 'window'};

  const mods = normalizeMods(combo.mods);
  const mod = primaryMod(mac);
  const lower = combo.key.toLowerCase();

  if (mods.length === 1 && mods[0] === 'ctrl' && lower === '`') {
    return {label: 'Toggle terminal', scope: 'app'};
  }

  if (mods.length === 1 && mods[0] === mod && lower === 'd') {
    return {label: 'Split right', scope: 'app'};
  }

  if (
    mods.length === 2 &&
    mods.includes(mod) &&
    mods.includes('shift') &&
    lower === 'd'
  ) {
    return {label: 'Split down', scope: 'app'};
  }

  if (
    (mac && mods.length === 1 && mods[0] === 'meta' && lower === 'k') ||
    (!mac &&
      mods.length === 2 &&
      mods.includes('ctrl') &&
      mods.includes('shift') &&
      lower === 'k')
  ) {
    return {label: 'Clear terminal', scope: 'terminal'};
  }

  if (
    (mac && mods.length === 1 && mods[0] === 'meta' && lower === 'f') ||
    (!mac &&
      mods.length === 2 &&
      mods.includes('ctrl') &&
      mods.includes('shift') &&
      lower === 'f')
  ) {
    return {label: 'Find in terminal', scope: 'terminal'};
  }

  const dup = existing.find(b => b.id !== editingId && sameKeyCombo(b, combo));

  if (dup) {
    return {
      label: dup.label || 'an existing terminal binding',
      scope: 'duplicate',
    };
  }

  return null;
}

export interface KeyEventLike {
  key: string;
  code?: string;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  metaKey: boolean;
}

/** Map a physical `KeyboardEvent.code` back to a base key name (for macOS Option dead keys). */
export function keyFromCode(code?: string): string | null {
  if (!code) return null;

  if (code.startsWith('Key') && code.length === 4) {
    return code.slice(3).toLowerCase();
  }

  if (code.startsWith('Digit') && code.length === 6) {
    return code.slice(5);
  }

  const map: Record<string, string> = {
    ArrowLeft: 'ArrowLeft',
    ArrowRight: 'ArrowRight',
    ArrowUp: 'ArrowUp',
    ArrowDown: 'ArrowDown',
    Backspace: 'Backspace',
    Delete: 'Delete',
    Enter: 'Enter',
    Escape: 'Escape',
    Tab: 'Tab',
    Space: ' ',
    Home: 'Home',
    End: 'End',
    PageUp: 'PageUp',
    PageDown: 'PageDown',
    Minus: '-',
    Equal: '=',
    BracketLeft: '[',
    BracketRight: ']',
    Backslash: '\\',
    Semicolon: ';',
    Quote: "'",
    Backquote: '`',
    Comma: ',',
    Period: '.',
    Slash: '/',
  };

  return map[code] ?? null;
}

/**
 * Find the matching custom terminal key binding for a DOM keyboard event.
 * Window-reserved shortcuts are never matched so window controls always keep working.
 */
export function matchTerminalKeyBinding(
  bindings: readonly TerminalKeyBinding[],
  event: KeyEventLike,
  mac: boolean,
  local = true,
): TerminalKeyBinding | null {
  if (bindings.length === 0) return null;

  const mods: TerminalKeyModifier[] = [];
  if (event.ctrlKey) mods.push('ctrl');
  if (event.altKey) mods.push('alt');
  if (event.shiftKey) mods.push('shift');
  if (event.metaKey) mods.push('meta');

  const keyLower = event.key.toLowerCase();
  const codeKey = keyFromCode(event.code)?.toLowerCase() ?? null;

  for (const binding of bindings) {
    if (binding.mods.length !== mods.length) continue;
    if (!binding.mods.every((m, i) => m === mods[i])) continue;

    const target = binding.key.toLowerCase();
    const keyMatch =
      keyLower === target ||
      (binding.code !== undefined &&
        event.code !== undefined &&
        binding.code === event.code) ||
      ((event.altKey || event.shiftKey || event.ctrlKey) &&
        codeKey !== null &&
        codeKey === target);

    if (!keyMatch) continue;
    if (findWindowReservation(binding, mac, local)) return null;

    return binding;
  }

  return null;
}
