import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {test, type TestContext} from 'node:test';

import {
  readTerminalAppearance,
  readTerminalAppearanceCatalog,
} from '../src/main/terminal-appearance.ts';
import {trimTerminalGutter} from '../src/renderer/src/features/terminal/terminal-interaction.ts';
import {
  APPLE_TERMINAL_BASIC,
  namedTheme,
  TERMINAL_THEMES,
} from '../src/shared/terminal-themes.ts';

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'loop-terminal-'));
  t.after(() => rmSync(home, {recursive: true, force: true}));

  return {
    home,
    write(name: string, text: string, mtimeSeconds?: number) {
      const path = join(home, name);
      mkdirSync(dirname(path), {recursive: true});
      writeFileSync(path, text);

      if (mtimeSeconds !== undefined) {
        utimesSync(path, mtimeSeconds, mtimeSeconds);
      }

      return path;
    },
    read(env: NodeJS.ProcessEnv = {}, platform: NodeJS.Platform = 'linux') {
      return readTerminalAppearance(
        home,
        {LOCALAPPDATA: home, ...env},
        platform,
      );
    },
    catalog(env: NodeJS.ProcessEnv = {}, platform: NodeJS.Platform = 'linux') {
      return readTerminalAppearanceCatalog(
        home,
        {LOCALAPPDATA: home, ...env},
        platform,
      );
    },
  };
}

test(
  'includes and themes stay in their folders when a link points elsewhere',
  {skip: process.platform === 'win32'},
  async t => {
    const {home, write, catalog} = fixture(t);

    const link = (name: string, target: string) => {
      const file = join(home, name);
      mkdirSync(dirname(file), {recursive: true});
      symlinkSync(target, file);
    };

    write('.config/kitty/kitty.conf', 'include local.conf\ninclude other.conf');
    link(
      '.config/kitty/local.conf',
      write('.config/kitty/colors.conf', 'font_size 16'),
    );

    link('.config/kitty/other.conf', write('other.conf', 'font_size 22'));

    write('.config/ghostty/config', 'config-file = other\ntheme = TestLink');
    link('.config/ghostty/other', write('other', 'font-size = 22'));
    link(
      '.config/ghostty/themes/TestLink',
      write('theme', 'background = #123456'),
    );

    write('.config/alacritty/alacritty.toml', 'import = ["colors/other.toml"]');
    link(
      '.config/alacritty/colors',
      dirname(write('outside/other.toml', '[font]\nsize = 22')),
    );

    write(
      '.config/warp-terminal/user_preferences.json',
      '{"prefs":{"Theme":"TestLink"}}',
    );

    link(
      '.warp/themes/TestLink.yaml',
      write('theme.yaml', 'background: "#123456"'),
    );

    const {profiles} = await catalog();
    const byName = new Map(profiles.map(p => [p.source, p]));
    assert.equal(byName.size, 4);
    assert.equal(byName.get('kitty')?.fontSize, 16);
    assert.equal(byName.get('Ghostty')?.fontSize, undefined);
    assert.notEqual(byName.get('Ghostty')?.colors?.background, '#123456');
    assert.equal(byName.get('Alacritty')?.fontSize, undefined);
    assert.equal(byName.get('Warp')?.colors, undefined);
  },
);

test(
  'a linked config folder can use nested local includes',
  {skip: process.platform === 'win32'},
  async t => {
    const {home, write, read} = fixture(t);
    const config = write(
      'dotfiles/kitty/kitty.conf',
      'include themes/main.conf',
    );

    write('dotfiles/kitty/themes/main.conf', 'include colors.conf');
    write('dotfiles/kitty/themes/colors.conf', 'background #123456');
    mkdirSync(join(home, '.config'));
    symlinkSync(dirname(config), join(home, '.config/kitty'));
    assert.equal((await read())?.colors?.background, '#123456');
  },
);

test('rank by launch env first, then customized recency, never hardcoding Ghostty first', async t => {
  const {write, read, catalog} = fixture(t);
  assert.equal(await read(), null);

  // Older Ghostty config vs newer kitty config: kitty should win on desktop/Dock launch!
  write('.config/ghostty/config', 'font-size = 15', 1_700_000_000);
  write(
    '.config/kitty/kitty.conf',
    [
      'font_family auto',
      'font_size 17',
      'cursor_shape beam',
      'cursor_blink_interval 0',
      'window_padding_width 10 14',
      'macos_option_as_alt yes',
      'copy_on_select clipboard',
      'scrollback_lines 20000',
      'disable_ligatures always',
      'include themes/custom.conf',
      'color4 #abc123',
      'shell ignored',
    ].join('\n'),
    1_700_010_000,
  );

  write(
    '.config/kitty/themes/custom.conf',
    'color4 #000000\ncolor9 #ffeeaa\nbackground #123456',
    1_700_010_000,
  );

  const discovered = await catalog();
  assert.equal(discovered.recommended, 'kitty');
  assert.deepEqual(
    discovered.profiles.map(p => p.source),
    ['kitty', 'Ghostty'],
  );

  assert.deepEqual(discovered.profiles[0], {
    source: 'kitty',
    // font_family auto must NOT become fontFamily: 'auto'
    fontSize: 17,
    cursorStyle: 'bar',
    cursorBlink: false,
    paddingY: 10,
    paddingX: 14,
    macOptionIsMeta: true,
    copyOnSelect: true,
    scrollback: 20000,
    ligatures: false,
    colors: {blue: '#abc123', brightRed: '#ffeeaa', background: '#123456'},
  });

  // Launch environment overrides recency.
  const ghosttyLaunch = await catalog({TERM_PROGRAM: 'ghostty'});
  assert.equal(ghosttyLaunch.recommended, 'Ghostty');
  assert.equal(ghosttyLaunch.profiles[0]?.fontSize, 15);
});

test('read Alacritty imported themes, behavior, and skip broken TOML cleanly', async t => {
  const {write, read} = fixture(t);
  // Uncustomized Ghostty config should lose to customized Alacritty even if newer.
  write('.config/ghostty/config', 'scrollback-limit = 9000', 1_700_099_000);
  write(
    '.config/alacritty/themes/night.toml',
    [
      '[colors.primary]',
      'background = "#302040"',
      'foreground = "#f0e8ff"',
      '[colors.bright]',
      'cyan = "0xaabbcc"',
    ].join('\n'),
    1_700_000_000,
  );

  write(
    '.config/alacritty/alacritty.toml',
    [
      '[general]',
      'import = ["themes/night.toml"]',
      '[font]',
      'size = 13.5',
      '[font.normal]',
      'family = "Fira Code"',
      'style = "Medium"',
      '[cursor.style]',
      'shape = "Underline"',
      'blinking = "Never"',
      '[window]',
      'padding = { x = 5, y = 8 }',
      'option_as_alt = "Both"',
      '[colors]',
      'draw_bold_text_with_bright_colors = false',
      '[selection]',
      'save_to_clipboard = true',
      '[scrolling]',
      'history = 15000',
    ].join('\n'),
    1_700_000_000,
  );

  assert.deepEqual(await read(), {
    source: 'Alacritty',
    fontFamily: 'Fira Code',
    fontWeight: 500,
    fontSize: 13.5,
    paddingX: 5,
    paddingY: 8,
    colors: {
      background: '#302040',
      foreground: '#f0e8ff',
      brightCyan: '#aabbcc',
    },
    cursorStyle: 'underline',
    cursorBlink: false,
    macOptionIsMeta: true,
    drawBoldTextInBrightColors: false,
    copyOnSelect: true,
    scrollback: 15000,
  });

  write('.config/alacritty/alacritty.toml', '[broken');
  const fallback = await read({TERM_PROGRAM: 'Alacritty'});
  assert.equal(fallback?.source, 'Ghostty');
});

test('parse WezTerm font_with_fallback, table syntax, cursor, padding, and inline colors safely', async t => {
  const {write, read} = fixture(t);
  write(
    '.wezterm.lua',
    [
      '-- config.font_size = 8',
      'config.font = wezterm.font_with_fallback({ { family = "JetBrains Mono", weight = "Medium" }, "Symbols Nerd Font" })',
      'config.font_size = 15.5',
      'config.line_height = 1.25',
      'config.default_cursor_style = "SteadyBar"',
      'config.scrollback_lines = 12000',
      'config.send_composed_key_when_left_alt_is_pressed = false',
      'config.window_padding = { left = 12, right = 12, top = 8, bottom = 8 }',
      'config.color_scheme = "Tokyo Night"',
      'config.colors = {',
      '  background = "#101118",',
      '  ansi = { "#000000", "#ff1122" },',
      '}',
      'error("Do not evaluate this file")',
    ].join('\n'),
  );

  const appearance = await read();
  assert.equal(appearance?.source, 'WezTerm');
  assert.equal(appearance?.fontFamily, '"JetBrains Mono", "Symbols Nerd Font"');
  assert.equal(appearance?.fontWeight, 500);
  assert.equal(appearance?.fontSize, 15.5);
  assert.equal(appearance?.lineHeight, 1.25);
  assert.equal(appearance?.cursorStyle, 'bar');
  assert.equal(appearance?.cursorBlink, false);
  assert.equal(appearance?.scrollback, 12000);
  assert.equal(appearance?.macOptionIsMeta, true);
  assert.equal(appearance?.paddingX, 12);
  assert.equal(appearance?.paddingY, 8);
  assert.equal(appearance?.colors?.background, '#101118');
  assert.equal(appearance?.colors?.red, '#ff1122');
  assert.equal(appearance?.colors?.green, TERMINAL_THEMES.TokyoNight?.green);
});

test('WezTerm uses the terminal font and ignores nested fonts', async t => {
  const {write, read} = fixture(t);
  const frame = "window_frame = { font = wezterm.font { family = 'Roboto' } }";
  const font = "font = wezterm.font 'JetBrains Mono'";
  write('.wezterm.lua', `config.${frame}\nconfig.${font}`);
  assert.equal((await read())?.fontFamily, 'JetBrains Mono');
  write(
    '.wezterm.lua',
    `return {\n${frame},\nfont_rules = {{\nfont = wezterm.font 'Italic'\n}},\n${font}\n}`,
  );

  assert.equal((await read())?.fontFamily, 'JetBrains Mono');
  write('.wezterm.lua', `return {\n${frame}\n}`);
  assert.equal((await read())?.fontFamily, undefined);
});

test('WezTerm reads the font from the config after a handler returns a table', async t => {
  const {write, read} = fixture(t);
  const handler = `wezterm.on('format-tab-title', function()
    return {
      { Text = 'tab }' },
    }
  end)`;

  write(
    '.wezterm.lua',
    `${handler}\nreturn { font = wezterm.font('JetBrains Mono') }`,
  );

  assert.equal((await read())?.fontFamily, 'JetBrains Mono');

  const other =
    "local function label()\n  return { font = wezterm.font 'Title' }\nend";

  write('.wezterm.lua', `${other}\nreturn { font_size = 14 }`);
  assert.equal((await read())?.fontFamily, undefined);
});

test('WezTerm uses the last font on the returned config variable', async t => {
  const {write, read} = fixture(t);

  for (const name of ['c', 'cfg', 'M', 'config']) {
    write(
      '.wezterm.lua',
      [
        `local ${name} = wezterm.config_builder()`,
        `${name}.font = wezterm.font('Old Font')`,
        'local function title()',
        "  return { font = wezterm.font 'Title' }",
        'end',
        `${name}.font = wezterm.font('Fira Code')`,
        "local font = wezterm.font('Label')",
        '--[[',
        `${name}.font = wezterm.font('Comment')`,
        ']]',
        "other.font = wezterm.font('Other')",
        `${name}.window_frame = { font = wezterm.font('Frame') }`,
        `return ${name}`,
      ].join('\n'),
    );

    assert.equal((await read())?.fontFamily, 'Fira Code');
  }

  write('.wezterm.lua', "local c = {font = wezterm.font 'Menlo'}\nreturn (c)");
  assert.equal((await read())?.fontFamily, 'Menlo');
});

test('WezTerm ignores comments inside font lists and options', async t => {
  const {write, read} = fixture(t);

  write(
    '.wezterm.lua',
    `config.font = wezterm.font_with_fallback({
      -- 'Fira Code',
      "JetBrains Mono", -- "Old fallback",
      --[=[ {family = 'Unused', weight = 'Bold'}, ]=]
      'Symbols--Mono',
    })`,
  );

  const fallback = await read();
  assert.equal(fallback?.fontFamily, '"JetBrains Mono", "Symbols--Mono"');
  assert.equal(fallback?.fontWeight, undefined);

  write(
    '.wezterm.lua',
    `return {
      font = wezterm.font {
        -- family = 'Unused',
        family = 'Menlo', -- weight = 'Bold',
        --[[ weight = 'Heavy', ]]
        weight = 'Medium',
      },
    }`,
  );

  const options = await read();
  assert.equal(options?.fontFamily, 'Menlo');
  assert.equal(options?.fontWeight, 500);
});

test('read Windows Terminal dual light/dark colorScheme and profile inheritance', async t => {
  const {write, read} = fixture(t);
  write(
    'Microsoft/Windows Terminal/settings.json',
    '// user settings\n' +
      JSON.stringify({
        defaultProfile: 'favorite',
        copyOnSelect: true,
        profiles: {
          defaults: {
            font: {face: 'Cascadia Mono', size: 14, weight: 'semi-bold'},
          },
          list: [
            {guid: 'other', font: {size: 11}},
            {
              guid: 'favorite',
              font: {size: 18, cellHeight: 1.3},
              colorScheme: {dark: 'Custom', light: 'One Half Light'},
              cursorShape: 'bar',
              padding: '12, 8',
              historySize: 25000,
              intenseTextStyle: 'bold',
              commandline: 'ignored',
            },
          ],
        },
        schemes: [
          {
            name: 'Custom',
            brightGreen: '#00fc00',
            background: '#123456',
            cursorColor: '#eeeeee',
          },
        ],
      }),
  );

  assert.deepEqual(await read({WT_SESSION: '1'}, 'win32'), {
    source: 'Windows Terminal',
    fontFamily: 'Cascadia Mono',
    fontSize: 18,
    fontWeight: 600,
    lineHeight: 1.3,
    cursorStyle: 'bar',
    paddingX: 12,
    paddingY: 8,
    copyOnSelect: true,
    scrollback: 25000,
    drawBoldTextInBrightColors: false,
    colors: {brightGreen: '#00fc00', background: '#123456', cursor: '#eeeeee'},
    lightColors: TERMINAL_THEMES['One Half Light'],
  });
});

test('Windows Terminal maps purple in schemes and profile overrides', async t => {
  const {write, read} = fixture(t);
  const file = 'Microsoft/Windows Terminal/settings.json';
  const schemes = [
    {name: 'Custom', purple: '#123456', brightPurple: '#abcdef'},
  ];

  const defaults = {colorScheme: 'Custom'};
  write(file, JSON.stringify({schemes, profiles: {defaults}}));
  const custom = await read({WT_SESSION: '1'}, 'win32');
  assert.deepEqual(custom?.colors, {
    magenta: '#123456',
    brightMagenta: '#abcdef',
  });

  const overrides = {...defaults, purple: '#654321', brightPurple: '#fedcba'};
  write(file, JSON.stringify({schemes, profiles: {defaults: overrides}}));
  const result = await read({WT_SESSION: '1'}, 'win32');
  assert.deepEqual(result?.colors, {
    magenta: '#654321',
    brightMagenta: '#fedcba',
  });
});

test('Windows Terminal keeps a single palette when the profile overrides the foreground', async t => {
  const {write, read} = fixture(t);
  const defaults = {colorScheme: 'One Half Dark', foreground: '#ffffff'};
  write(
    'Microsoft/Windows Terminal/settings.json',
    JSON.stringify({profiles: {defaults}}),
  );

  const result = await read({WT_SESSION: '1'}, 'win32');
  assert.deepEqual(result?.colors, {
    ...TERMINAL_THEMES['One Half Dark'],
    foreground: '#ffffff',
  });

  assert.equal(result?.lightColors, undefined);
});

test('Cursor can identify itself when the terminal program is vscode', async t => {
  const {write, read} = fixture(t);

  for (const editor of ['Code', 'Cursor']) {
    write(
      `.config/${editor}/User/settings.json`,
      '{"terminal.integrated.fontSize": 14}',
    );
  }

  assert.equal((await read({TERM_PROGRAM: 'vscode'}))?.source, 'VS Code');
  assert.equal(
    (await read({TERM_PROGRAM: 'vscode', CURSOR_TRACE_ID: 'test'}))?.source,
    'Cursor',
  );
});

test('read VS Code, Zed, and Warp terminal configs when customized', async t => {
  const {write, catalog} = fixture(t);

  write(
    '.config/Code/User/settings.json',
    JSON.stringify({
      'terminal.integrated.fontFamily': 'Hack Nerd Font',
      'terminal.integrated.fontSize': 14,
      'terminal.integrated.cursorStyle': 'line',
      'terminal.integrated.cursorBlinking': false,
      'terminal.integrated.copyOnSelection': true,
      'workbench.colorCustomizations': {
        'terminal.background': '#181825',
      },
    }),
    1_700_020_000,
  );

  write(
    '.config/zed/settings.json',
    JSON.stringify({
      terminal: {
        font_family: 'Iosevka',
        font_size: 15,
        cursor_shape: 'bar',
        blinking: 'off',
        option_as_meta: true,
      },
    }),
    1_700_010_000,
  );

  write(
    '.config/warp-terminal/user_preferences.json',
    JSON.stringify({
      prefs: {
        FontName: '"Berkeley Mono"',
        FontSize: '13.5',
        Theme: '"my_theme"',
      },
    }),
    1_700_005_000,
  );

  write(
    '.warp/themes/my_theme.yaml',
    [
      'background: "#111827"',
      'foreground: "#f3f4f6"',
      'accent: "#60a5fa"',
      'terminal_colors:',
      '  normal:',
      '    red: "#ef4444"',
      '  bright:',
      '    blue: "#93c5fd"',
    ].join('\n'),
    1_700_005_000,
  );

  const discovered = await catalog();
  assert.deepEqual(
    discovered.profiles.map(p => p.source),
    ['VS Code', 'Zed', 'Warp'],
  );

  assert.equal(discovered.profiles[0]?.fontFamily, 'Hack Nerd Font');
  assert.equal(discovered.profiles[0]?.colors?.background, '#181825');
  assert.equal(discovered.profiles[1]?.fontFamily, 'Iosevka');
  assert.equal(discovered.profiles[2]?.fontFamily, 'Berkeley Mono');
  assert.equal(discovered.profiles[2]?.colors?.background, '#111827');
  assert.equal(discovered.profiles[2]?.colors?.brightBlue, '#93c5fd');
});

test(
  'read iTerm2 dual light/dark colors + behavior and macOS Terminal.app Basic light palette',
  {skip: process.platform !== 'darwin'},
  async t => {
    const {write, read} = fixture(t);

    // 1. iTerm2 with separate light & dark colors + behavior fields
    const itermPath = write(
      'Library/Preferences/com.googlecode.iterm2.plist',
      JSON.stringify({
        'Default Bookmark Guid': 'preferred',
        CopySelection: true,
        'New Bookmarks': [
          {Guid: 'other', Name: 'Other', 'Normal Font': 'Monaco 12'},
          {
            Guid: 'preferred',
            Name: 'Main',
            'Normal Font': 'Menlo-Regular 16',
            'Cursor Type': 1,
            'Blinking Cursor': false,
            'Use Bright Bold': false,
            'ASCII Ligatures': true,
            'Option Key Sends': 2,
            'Scrollback Lines': 15000,
            'Use Separate Colors for Light and Dark Mode': true,
            'Background Color (Dark)': {
              'Red Component': 0.1,
              'Green Component': 0.1,
              'Blue Component': 0.15,
            },
            'Background Color (Light)': {
              'Color Space': 'sRGB',
              'Red Component': 0.98,
              'Green Component': 0.98,
              'Blue Component': 0.98,
            },
            'Ansi 4 Color (Dark)': {
              'Color Space': 'Calibrated',
              'Red Component': 0.5,
              'Green Component': 0.22,
              'Blue Component': 0.41,
            },
            Command: 'ignored',
          },
        ],
      }),
    );

    execFileSync('/usr/bin/plutil', ['-convert', 'binary1', itermPath]);
    // The first load of fonts and colours on a machine can take longer than the app waits for them.
    execFileSync('/usr/bin/osascript', [
      '-l',
      'JavaScript',
      '-e',
      "ObjC.import('AppKit'); $.NSFont.fontWithNameSize('Menlo-Regular', 16); $.NSColor.blackColor.colorUsingColorSpace($.NSColorSpace.sRGBColorSpace); 1",
    ]);

    const iterm = await read({}, 'darwin');
    assert.deepEqual(iterm, {
      source: 'iTerm2',
      fontSize: 16,
      fontFamily: 'Menlo',
      cursorStyle: 'bar',
      cursorBlink: false,
      drawBoldTextInBrightColors: false,
      ligatures: true,
      macOptionIsMeta: true,
      copyOnSelect: true,
      scrollback: 15000,
      colors: {background: '#222333', blue: '#934d7c'},
      lightColors: {background: '#fafafa'},
    });

    // 2. Untouched macOS Terminal.app Basic profile gets Apple's light Basic palette (not Ghostty Dark).
    const termPath = write(
      'Library/Preferences/com.apple.Terminal.plist',
      JSON.stringify({
        'Default Window Settings': 'Basic',
        'Window Settings': {
          Basic: {
            CursorType: 2,
            useOptionAsMetaKey: true,
          },
        },
      }),
    );

    execFileSync('/usr/bin/plutil', ['-convert', 'binary1', termPath]);
    const appleTerm = await read({TERM_PROGRAM: 'Apple_Terminal'}, 'darwin');
    assert.equal(appleTerm?.source, 'Terminal');
    assert.equal(appleTerm?.cursorStyle, 'bar');
    assert.equal(appleTerm?.macOptionIsMeta, true);
    assert.deepEqual(appleTerm?.colors, APPLE_TERMINAL_BASIC);
  },
);

test('all palettes have a full set of terminal colors and namedTheme resolves common aliases', () => {
  for (const palette of Object.values(TERMINAL_THEMES)) {
    assert.equal(Object.keys(palette).length, 22);
    for (const color of Object.values(palette))
      assert.match(color, /^#[a-f0-9]{6}$/i);
  }

  assert.equal(namedTheme('OneHalfDark'), TERMINAL_THEMES['One Half Dark']);
  assert.equal(namedTheme('Tokyo Night'), TERMINAL_THEMES.TokyoNight);
  assert.equal(
    namedTheme('Solarized Dark (Gogh)'),
    TERMINAL_THEMES['Solarized Dark'],
  );
});

test('trim only common leading spaces on multiline copies', () => {
  assert.equal(trimTerminalGutter('   a\r\n     b\r\n'), 'a\r\n  b\r\n');
  assert.equal(trimTerminalGutter('   a'), '   a');
  assert.equal(trimTerminalGutter('   a\n  b\nc'), '   a\n  b\nc');
});
