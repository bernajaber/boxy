import assert from 'node:assert/strict';
import {readdirSync, readFileSync} from 'node:fs';
import {join, relative, resolve, sep} from 'node:path';
import test from 'node:test';

const desktopRoot = resolve(import.meta.dirname, '..');
const repoRoot = resolve(desktopRoot, '../..');
const rendererSrc = join(desktopRoot, 'src/renderer/src');

function walkFiles(dir: string, exts: readonly string[]): string[] {
  const out: string[] = [];

  for (const entry of readdirSync(dir, {withFileTypes: true})) {
    const full = join(dir, entry.name);

    if (entry.isDirectory()) {
      out.push(...walkFiles(full, exts));
    } else if (exts.some(ext => entry.name.endsWith(ext))) {
      out.push(full);
    }
  }

  return out;
}

function parseCssVars(css: string): Map<string, string> {
  const map = new Map<string, string>();

  for (const match of css.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
    map.set(match[1]!, match[2]!.replace(/\s+/g, ' ').trim());
  }

  return map;
}

function extractBlock(css: string, selector: string): string {
  const idx = css.indexOf(selector);
  assert.notEqual(idx, -1, `Missing selector ${selector}`);
  const open = css.indexOf('{', idx);
  let depth = 0;

  for (let i = open; i < css.length; i++) {
    if (css[i] === '{') depth++;
    else if (css[i] === '}') {
      depth--;
      if (depth === 0) return css.slice(open + 1, i);
    }
  }

  throw new Error(`Unclosed block for ${selector}`);
}

test('renderer files do not use undefined or colliding semantic utility tokens', () => {
  const forbidden: readonly {name: string; re: RegExp}[] = [
    {name: 'border-line', re: /\bborder-line(?:\/\d+)?\b/},
    {name: 'divide-line', re: /\bdivide-line\b/},
    {name: 'bg-hover', re: /\b(?:hover:)?bg-hover(?:\/\d+)?\b/},
    {name: 'bg-surface-hover', re: /\b(?:hover:)?bg-surface-hover(?:\/\d+)?\b/},
    {name: 'text-faint-ink', re: /\b(?:placeholder:)?text-faint-ink\b/},
    {name: 'text-cta-ink', re: /\b(?:hover:)?text-cta-ink\b/},
    {name: 'bg-surface-1', re: /\bbg-surface-1\b/},
    {name: 'bg-surface-raised', re: /\bbg-surface-raised(?:\/\d+)?\b/},
    {name: 'text-danger-ink', re: /\b(?:hover:)?text-danger-ink\b/},
    {name: 'bg-attention-soft', re: /\bbg-attention-soft(?:\/\d+)?\b/},
    {
      name: 'bg-success (use bg-success-soft or bg-success-ink)',
      re: /\bbg-success(?![-\w])/,
    },
    {name: 'text-panel', re: /\btext-panel\b/},
    {name: 'bg-panel', re: /\bbg-panel\b/},
    {name: 'bg-diff-insert-bg', re: /\bbg-diff-insert-bg\b/},
    {name: 'bg-danger-soft', re: /\bbg-danger-soft\b/},
    {name: 'bg-bg-main', re: /\bbg-bg-main\b/},
    {name: 'text-warn (use text-warning-ink)', re: /\btext-warn(?![-\w])/},
    {name: 'hover:bg-muted-soft', re: /\bhover:bg-muted-soft(?:\/\d+)?\b/},
    {
      name: 'hover:bg-hairline-soft (use hover:bg-floor-hover)',
      re: /\bhover:bg-hairline-soft(?:\/\d+)?\b/,
    },
    {
      name: 'text-muted (collides with shadcn surface; use text-muted-ink)',
      re: /\btext-muted(?![-\w])/,
    },
    {name: 'shadow-(--shadow-xs)', re: /shadow-\(--shadow-xs\)/},
    {name: 'var(--hairline)', re: /var\(--hairline\)/},
    {name: 'var(--color-muted-ink)', re: /var\(--color-muted-ink\)/},
    {
      name: 'var(--color-primary-foreground)',
      re: /var\(--color-primary-foreground\)/,
    },
  ];

  const violations: string[] = [];

  for (const file of walkFiles(rendererSrc, ['.ts', '.tsx', '.css'])) {
    const rel = relative(rendererSrc, file).split(sep).join('/');

    if (
      rel.startsWith('styles/') ||
      rel.endsWith('.test.ts') ||
      rel.endsWith('.test.tsx')
    ) {
      continue;
    }

    const content = readFileSync(file, 'utf8');

    for (const rule of forbidden) {
      if (rule.re.test(content)) {
        violations.push(`${rel}: ${rule.name}`);
      }
    }
  }

  assert.deepEqual(
    violations,
    [],
    `Forbidden/undefined design tokens found:\n${violations.join('\n')}`,
  );
});

test('renderer files use text-attention-ink instead of low-contrast pale pink text classes', () => {
  const re = /\btext-(?:cta|accent-3|attention)(?![-\w])/;
  const violations: string[] = [];

  for (const file of walkFiles(rendererSrc, ['.ts', '.tsx'])) {
    const rel = relative(rendererSrc, file).split(sep).join('/');
    if (rel.endsWith('.test.ts') || rel.endsWith('.test.tsx')) continue;
    const content = readFileSync(file, 'utf8');

    if (re.test(content)) {
      violations.push(rel);
    }
  }

  assert.deepEqual(
    violations,
    [],
    `Use text-attention-ink instead of pale pink text-cta/text-accent-3/text-attention:\n${violations.join('\n')}`,
  );
});

test('renderer UI chrome avoids raw Tailwind palette colors outside explicit allowlist', () => {
  const allowlist = new Set([
    // Voice HUD animated waveform gradients
    'features/voice/voice-hud.tsx',
    // GitHub merged-PR purple icon
    'features/sidebar/pr-mark.tsx',
    'features/sidebar/place-header.tsx',
    'features/sidebar/pr-grouped-tree.tsx',
    // Brand link chips (Linear / GitHub / Notion / etc.)
    'components/link-chips.ts',
  ]);

  const rawPaletteRe =
    /\b(?:bg|text|border|ring|from|to|via)-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-[0-9]{2,3}\b/;

  const violations: string[] = [];

  for (const file of walkFiles(rendererSrc, ['.ts', '.tsx'])) {
    const rel = relative(rendererSrc, file).split(sep).join('/');

    if (
      allowlist.has(rel) ||
      rel.endsWith('.test.ts') ||
      rel.endsWith('.test.tsx')
    ) {
      continue;
    }

    const content = readFileSync(file, 'utf8');
    const match = content.match(rawPaletteRe);

    if (match) {
      violations.push(`${rel}: ${match[0]}`);
    }
  }

  assert.deepEqual(
    violations,
    [],
    `Raw Tailwind palette colors found outside allowlist:\n${violations.join('\n')}`,
  );
});

test('canvas kit.css semantic palette stays in sync with desktop n8n themes', () => {
  const lightVars = parseCssVars(
    readFileSync(join(rendererSrc, 'styles/themes/n8n-light.css'), 'utf8'),
  );

  const darkVars = parseCssVars(
    readFileSync(join(rendererSrc, 'styles/themes/n8n-dark.css'), 'utf8'),
  );

  const kitCss = readFileSync(
    join(repoRoot, 'packages/host/src/canvas/kit.css'),
    'utf8',
  );

  const kitLight = parseCssVars(extractBlock(kitCss, ':root {'));
  const kitDark = parseCssVars(
    extractBlock(kitCss, ":root[data-mode='dark'] {"),
  );

  const sharedRoles = [
    '--color-canvas',
    '--color-surface',
    '--color-surface-soft',
    '--color-ink',
    '--color-body',
    '--color-muted',
    '--color-muted-soft',
    '--color-hairline',
    '--color-hairline-strong',
    '--color-primary',
    '--color-on-primary',
    '--color-danger',
    '--color-success-ink',
    '--color-success-soft',
    '--color-info-ink',
    '--color-info-soft',
    '--color-warning-ink',
    '--color-warning-soft',
    '--color-error-ink',
    '--color-error-soft',
  ];

  for (const role of sharedRoles) {
    assert.equal(
      kitLight.get(role),
      lightVars.get(role),
      `kit.css light mismatch for ${role}`,
    );

    assert.equal(
      kitDark.get(role),
      darkVars.get(role),
      `kit.css dark mismatch for ${role}`,
    );
  }
});

test('mod-slot-renderer ROOT_THEME_VARS all exist in desktop theme files', () => {
  const themeVars = new Set([
    ...parseCssVars(
      readFileSync(join(rendererSrc, 'styles/themes/n8n.css'), 'utf8'),
    ).keys(),
    ...parseCssVars(
      readFileSync(join(rendererSrc, 'styles/themes/n8n-light.css'), 'utf8'),
    ).keys(),
    ...parseCssVars(
      readFileSync(join(rendererSrc, 'styles/themes/n8n-dark.css'), 'utf8'),
    ).keys(),
  ]);

  const modRenderer = readFileSync(
    join(rendererSrc, 'features/mods/mod-slot-renderer.tsx'),
    'utf8',
  );

  const block = modRenderer.match(
    /const ROOT_THEME_VARS = \[([\s\S]*?)\] as const;/,
  );

  assert.ok(block, 'Expected ROOT_THEME_VARS in mod-slot-renderer.tsx');

  const missing: string[] = [];

  for (const match of block[1]!.matchAll(/'(--[a-z0-9-]+)'/g)) {
    if (!themeVars.has(match[1]!)) missing.push(match[1]!);
  }

  assert.deepEqual(
    missing,
    [],
    `ROOT_THEME_VARS missing from n8n theme CSS: ${missing.join(', ')}`,
  );
});

test('renderer UI chrome avoids raw 6-digit hex colors outside explicit allowlist', () => {
  const allowlist = new Set([
    // Brand marks & mascots
    'components/google-mark.tsx',
    'components/logo.tsx',
    'components/mascot.tsx',
    'components/mascot-art.tsx',
    'components/model-auth-badge.tsx',
    'components/share-logo.tsx',
    'components/source-icons.tsx',
    // Bot & project avatar/icon palettes
    'features/bots/bot-face.tsx',
    'features/bots/bot-palette.ts',
    'features/workspaces/project-icon.tsx',
    'features/tabs/tab-marks.ts',
    // Data charts, usage breakdown, and link-preview brand colors
    'features/context-meter/context-meter.tsx',
    'features/context-meter/turn-model.ts',
    'features/link-previews/github.tsx',
    'features/link-previews/linear.tsx',
    'features/usage/aggregate.ts',
    'features/usage/kinds.ts',
    // Theme swatches, onboarding mockups, and terminal/syntax palettes
    'features/onboarding/appearance-step.tsx',
    'features/onboarding/showcase-stages.tsx',
    'features/settings/editor-tab.tsx',
    'features/terminal/terminal-search.tsx',
    'lib/code-style.ts',
    'lib/syntax.ts',
  ]);

  const hexRe = /#[0-9a-fA-F]{6}\b/;

  const violations: string[] = [];

  for (const file of walkFiles(rendererSrc, ['.ts', '.tsx'])) {
    const rel = relative(rendererSrc, file).split(sep).join('/');

    if (
      allowlist.has(rel) ||
      rel.endsWith('.test.ts') ||
      rel.endsWith('.test.tsx')
    ) {
      continue;
    }

    const content = readFileSync(file, 'utf8');
    const match = content.match(hexRe);

    if (match) {
      violations.push(`${rel}: ${match[0]}`);
    }
  }

  assert.deepEqual(
    violations,
    [],
    `Raw hex colors found outside allowlist (use semantic tokens):\n${violations.join('\n')}`,
  );
});

test('mod-check-harness MOD_CHECK_THEME_VARS stay in sync with desktop n8n themes', () => {
  const lightVars = parseCssVars(
    readFileSync(join(rendererSrc, 'styles/themes/n8n-light.css'), 'utf8'),
  );

  const darkVars = parseCssVars(
    readFileSync(join(rendererSrc, 'styles/themes/n8n-dark.css'), 'utf8'),
  );

  const harness = readFileSync(
    join(repoRoot, 'packages/host/src/mods/mod-check-harness.ts'),
    'utf8',
  );

  const parseObj = (block: string): Map<string, string> => {
    const map = new Map<string, string>();

    for (const m of block.matchAll(/'(--[a-z0-9-]+)':\s*'([^']+)'/g)) {
      map.set(m[1]!, m[2]!);
    }

    return map;
  };

  const darkBlock = extractBlock(harness, 'dark: {');
  const lightBlock = extractBlock(harness, 'light: {');
  const harnessDark = parseObj(darkBlock);
  const harnessLight = parseObj(lightBlock);

  const n8nBaseVars = parseCssVars(
    readFileSync(join(rendererSrc, 'styles/themes/n8n.css'), 'utf8'),
  );

  const modRenderer = readFileSync(
    join(rendererSrc, 'features/mods/mod-slot-renderer.tsx'),
    'utf8',
  );

  const rootBlock = modRenderer.match(
    /const ROOT_THEME_VARS = \[([\s\S]*?)\] as const;/,
  );

  assert.ok(rootBlock, 'Expected ROOT_THEME_VARS in mod-slot-renderer.tsx');

  for (const match of rootBlock[1]!.matchAll(/'(--[a-z0-9-]+)'/g)) {
    const key = match[1]!;
    assert.ok(
      harnessLight.has(key),
      `mod-check-harness light missing ${key} from ROOT_THEME_VARS`,
    );

    assert.ok(
      harnessDark.has(key),
      `mod-check-harness dark missing ${key} from ROOT_THEME_VARS`,
    );
  }

  const sharedRoles = [
    '--color-canvas',
    '--color-floor',
    '--color-surface',
    '--color-surface-soft',
    '--color-surface-strong',
    '--color-ink',
    '--color-body',
    '--color-muted',
    '--color-muted-soft',
    '--color-hairline',
    '--color-hairline-soft',
    '--color-hairline-strong',
    '--color-primary',
    '--color-on-primary',
    '--color-selected',
    '--color-danger',
    '--color-success-ink',
    '--color-success-soft',
    '--color-info-ink',
    '--color-info-soft',
    '--color-warning-ink',
    '--color-warning-soft',
    '--color-error-ink',
    '--color-error-soft',
  ];

  for (const role of sharedRoles) {
    assert.equal(
      harnessLight.get(role),
      lightVars.get(role),
      `mod-check-harness light mismatch for ${role}`,
    );

    assert.equal(
      harnessDark.get(role),
      darkVars.get(role),
      `mod-check-harness dark mismatch for ${role}`,
    );
  }

  for (const radius of [
    '--radius-xs',
    '--radius-control',
    '--radius-card',
    '--radius-pill',
  ]) {
    assert.equal(
      harnessLight.get(radius),
      n8nBaseVars.get(radius),
      `mod-check-harness light mismatch for ${radius}`,
    );

    assert.equal(
      harnessDark.get(radius),
      n8nBaseVars.get(radius),
      `mod-check-harness dark mismatch for ${radius}`,
    );
  }
});
