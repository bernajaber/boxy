import {execFile} from 'node:child_process';
import {stat} from 'node:fs/promises';
import {join} from 'node:path';
import {promisify} from 'node:util';

import type {TerminalAppearance} from '@n8n-werk/protocol/host-api/types';

import {ANSI, APPLE_TERMINAL_BASIC} from '../shared/terminal-themes';
import {
  type RawITermKeyEntry,
  parseAppleTerminalKeyMap,
  parseITerm2KeyMap,
} from './terminal-key-parsers';
import type {DetectedProfile} from './terminal-profiles';

const run = promisify(execFile);

// AppKit can resolve PostScript font names, P3 colors, and archived Terminal colors.
// Pass all data as arguments. Only read visual/behavior fields. Never start the other application.
const READ_PROFILE = String.raw`
ObjC.import('AppKit');
function get(dict, key) {
  const value = dict && dict.objectForKey(key);
  return value && !value.isNil() ? value : null;
}
function run([path, app, requested, ansi]) {
  let root = $.NSDictionary.dictionaryWithContentsOfFile(path);
  if (root.isNil()) return '';
  const iterm = app === 'iTerm2';
  const value = (dict, key) => ObjC.unwrap(get(dict, key));

  // iTerm2 users often sync their plist from a local custom folder (never fetch URLs).
  if (iterm && value(root, 'LoadPrefsFromCustomFolder') === true) {
    const folder = value(root, 'PrefsCustomFolder');
    if (typeof folder === 'string' && folder.startsWith('/')) {
      const custom = $.NSDictionary.dictionaryWithContentsOfFile(folder + '/com.googlecode.iterm2.plist');
      if (!custom.isNil()) root = custom;
    }
  }

  let profile;
  let profileName = '';
  if (iterm) {
    const profiles = get(root, 'New Bookmarks');
    if (!profiles || !profiles.count) return '';
    const guid = value(root, 'Default Bookmark Guid');
    profile = profiles.objectAtIndex(0);
    for (let i = 0; i < profiles.count; i++) {
      const candidate = profiles.objectAtIndex(i);
      if (requested && value(candidate, 'Name') === requested) {
        profile = candidate;
        break;
      }
      if (guid && value(candidate, 'Guid') === guid) profile = candidate;
    }
    profileName = value(profile, 'Name') || '';
  } else {
    profileName = value(root, 'Default Window Settings') || value(root, 'Startup Window Settings') || 'Basic';
    profile = get(get(root, 'Window Settings'), profileName);
  }
  if (!profile) return '';
  const field = key => value(profile, key);
  const decode = (key, type) => {
    const data = get(profile, key);
    if (!data) return null;
    const obj = $.NSKeyedUnarchiver.unarchivedObjectOfClassFromDataError(type, data, null);
    return obj.isNil() ? null : obj;
  };
  const result = {};
  if (iterm) {
    const match = /^(.+) ([0-9.]+)$/.exec(field('Normal Font') || '');
    if (match) {
      result.fontSize = Number(match[2]);
      const font = $.NSFont.fontWithNameSize(match[1], result.fontSize);
      result.fontFamily = font.isNil() ? match[1] : ObjC.unwrap(font.familyName);
    }
    const style = field('Cursor Type');
    if (typeof style === 'number') result.cursorStyle = ['underline','bar','block'][style];
    if (typeof field('Blinking Cursor') === 'boolean') result.cursorBlink = field('Blinking Cursor');
    if (field('Vertical Spacing') > 0) result.lineHeight = field('Vertical Spacing');
    if (typeof field('Use Bright Bold') === 'boolean') result.drawBoldTextInBrightColors = field('Use Bright Bold');
    if (typeof field('ASCII Ligatures') === 'boolean') result.ligatures = field('ASCII Ligatures');
    const opt = field('Option Key Sends');
    if (opt === 2) result.macOptionIsMeta = true;
    else if (opt === 0) result.macOptionIsMeta = false;
    if (typeof value(root, 'CopySelection') === 'boolean') result.copyOnSelect = value(root, 'CopySelection');
    if (!field('Unlimited Scrollback') && typeof field('Scrollback Lines') === 'number' && field('Scrollback Lines') > 0) {
      result.scrollback = Math.round(field('Scrollback Lines'));
    }
  } else {
    const font = decode('Font', $.NSFont);
    if (font) {
      const family = ObjC.unwrap(font.familyName);
      result.fontFamily = family.startsWith('.') ? 'SF Mono' : family;
      result.fontSize = font.pointSize;
    }
    if (field('FontHeightSpacing') > 0) result.lineHeight = field('FontHeightSpacing');
    if (typeof field('CursorBlink') === 'boolean') result.cursorBlink = field('CursorBlink');
    const cursorType = field('CursorType');
    if (typeof cursorType === 'number') result.cursorStyle = ['block', 'underline', 'bar'][cursorType];
    if (typeof field('useOptionAsMetaKey') === 'boolean') result.macOptionIsMeta = field('useOptionAsMetaKey');
    if (typeof field('UseBrightBold') === 'boolean') result.drawBoldTextInBrightColors = field('UseBrightBold');
  }

  function toHex(rgb) {
    if (!rgb || !rgb.every(Number.isFinite)) return null;
    return '#' + rgb.map(v => ('0' + Math.round(Math.min(1, Math.max(0, v)) * 255).toString(16)).slice(-2)).join('');
  }

  function readITermColor(iKey, suffix) {
    const color = get(profile, iKey + suffix) || (suffix ? null : get(profile, iKey));
    if (!color) return null;
    const r = value(color, 'Red Component');
    const g = value(color, 'Green Component');
    const b = value(color, 'Blue Component');
    if (![r, g, b].every(Number.isFinite)) return null;
    const space = value(color, 'Color Space');
    if (space === 'sRGB') return toHex([r, g, b]);
    // iTerm2 uses calibrated RGB if the profile does not specify a color space.
    const source = space === 'P3'
      ? $.NSColor.colorWithDisplayP3RedGreenBlueAlpha(r, g, b, 1)
      : $.NSColor.colorWithCalibratedRedGreenBlueAlpha(r, g, b, 1);
    const srgb = source.colorUsingColorSpace($.NSColorSpace.sRGBColorSpace);
    if (srgb.isNil()) return null;
    return toHex([srgb.redComponent, srgb.greenComponent, srgb.blueComponent]);
  }

  function readAppleColor(appleKey) {
    const color = decode(appleKey, $.NSColor);
    if (!color) return null;
    const srgb = color.colorUsingColorSpace($.NSColorSpace.sRGBColorSpace);
    if (srgb.isNil()) return null;
    return toHex([srgb.redComponent, srgb.greenComponent, srgb.blueComponent]);
  }

  function readPalette(suffix) {
    const colors = {};
    const pairs = [
      ['background', 'Background Color', 'BackgroundColor'],
      ['foreground', 'Foreground Color', 'TextColor'],
      ['cursor', 'Cursor Color', 'CursorColor'],
      ['selectionBackground', 'Selection Color', 'SelectionColor'],
    ];
    if (iterm) {
      pairs.push(['cursorAccent', 'Cursor Text Color', '']);
      pairs.push(['selectionForeground', 'Selected Text Color', '']);
    }
    for (const [name, iKey, appleKey] of pairs) {
      const hex = iterm ? readITermColor(iKey, suffix) : readAppleColor(appleKey);
      if (hex) colors[name] = hex;
    }
    ansi.split(',').forEach((name, i) => {
      const hex = iterm
        ? readITermColor('Ansi ' + i + ' Color', suffix)
        : readAppleColor('ANSI' + name[0].toUpperCase() + name.slice(1) + 'Color');
      if (hex) colors[name] = hex;
    });
    return colors;
  }

  if (iterm && field('Use Separate Colors for Light and Dark Mode')) {
    const dark = readPalette(' (Dark)');
    const light = readPalette(' (Light)');
    const fallback = readPalette('');
    const mergedDark = Object.assign({}, fallback, dark);
    const mergedLight = Object.assign({}, fallback, light);
    if (Object.keys(mergedDark).length) result.colors = mergedDark;
    if (Object.keys(mergedLight).length) result.lightColors = mergedLight;
  } else {
    const colors = readPalette('');
    if (Object.keys(colors).length) result.colors = colors;
  }

  function readITermKeyMap(dict) {
    if (!dict) return null;
    const keys = dict.allKeys;
    if (!keys || !keys.count) return null;
    const out = {};
    for (let i = 0; i < keys.count; i++) {
      const k = ObjC.unwrap(keys.objectAtIndex(i));
      const entry = get(dict, k);
      if (!entry) continue;
      const action = value(entry, 'Action');
      const text = value(entry, 'Text');
      const label = value(entry, 'Label');
      if (typeof action === 'number') {
        out[k] = {
          Action: action,
          Text: typeof text === 'string' ? text : '',
          Label: typeof label === 'string' ? label : '',
        };
      }
    }
    return Object.keys(out).length ? out : null;
  }

  function readAppleKeyMap(dict) {
    if (!dict) return null;
    const keys = dict.allKeys;
    if (!keys || !keys.count) return null;
    const out = {};
    for (let i = 0; i < keys.count; i++) {
      const k = ObjC.unwrap(keys.objectAtIndex(i));
      const v = value(dict, k);
      if (typeof v === 'string') out[k] = v;
    }
    return Object.keys(out).length ? out : null;
  }

  const keyMaps = iterm
    ? {
        profile: readITermKeyMap(get(profile, 'Keyboard Map')),
        global: readITermKeyMap(get(root, 'GlobalKeyMap')),
      }
    : {
        apple: readAppleKeyMap(get(profile, 'keyMapBoundKeys')),
      };

  return JSON.stringify({appearance: result, profileName, keyMaps});
}
`;

export async function macTerminalProfile(
  home: string,
  app: 'iTerm2' | 'Terminal',
  requested = '',
): Promise<DetectedProfile | null> {
  const domain =
    app === 'iTerm2' ? 'com.googlecode.iterm2' : 'com.apple.Terminal';

  const path = join(home, 'Library', 'Preferences', domain + '.plist');
  const file = await stat(path).catch(() => null);
  if (!file?.isFile() || file.size > 8 * 1024 * 1024) return null;

  const {stdout} = await run(
    '/usr/bin/osascript',
    [
      '-l',
      'JavaScript',
      '-e',
      READ_PROFILE,
      path,
      app,
      requested,
      ANSI.join(','),
    ],
    // Takes a fraction of a second, but a busy Mac can need seconds to start it, and then no profile would be found.
    {timeout: 10_000, maxBuffer: 256 * 1024},
  );

  if (!stdout.trim()) return null;
  const parsed = JSON.parse(stdout) as {
    appearance: TerminalAppearance;
    profileName?: string;
    keyMaps?: {
      profile?: Record<string, RawITermKeyEntry> | null;
      global?: Record<string, RawITermKeyEntry> | null;
      apple?: Record<string, unknown> | null;
    };
  };

  const appearance = parsed.appearance;
  const keyBindings =
    app === 'iTerm2'
      ? parseITerm2KeyMap(parsed.keyMaps?.profile, parsed.keyMaps?.global)
      : parseAppleTerminalKeyMap(parsed.keyMaps?.apple);

  if (keyBindings.length > 0) appearance.keyBindings = keyBindings;

  // Apple omits default colors from the built-in "Basic" profile. Fill them in so Terminal.app
  // users get Terminal.app's real light appearance instead of a dark fallback.
  const isUntouchedBasic =
    app === 'Terminal' &&
    (parsed.profileName === 'Basic' || !parsed.profileName) &&
    !appearance.colors;

  const customized =
    app === 'iTerm2'
      ? Object.keys(appearance).length > 0
      : !isUntouchedBasic && Object.keys(appearance).length > 0;

  if (isUntouchedBasic) {
    appearance.colors = {...APPLE_TERMINAL_BASIC};
  }

  return {
    appearance,
    mtimeMs: file.mtimeMs,
    customized,
  };
}
