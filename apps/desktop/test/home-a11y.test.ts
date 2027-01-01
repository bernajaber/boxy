import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {test} from 'node:test';

const RENDERER = join(import.meta.dirname, '..', 'src', 'renderer', 'src');
const read = (path: string) => readFileSync(join(RENDERER, path), 'utf8');

test('Draft sidebar row keeps accessible name aligned with visible text and badge uses high-contrast semantic tokens', () => {
  const src = read('features/sidebar/draft-item.tsx');

  // Visible text inside SidebarRowMain is "<title> Draft", so aria-label must
  // place the title before "Draft" and keep a DOM space between the adjacent
  // spans (WCAG 2.5.3 label-content-name-mismatch).
  assert.doesNotMatch(src, /aria-label=\{`Draft: \$\{title\}`\}/);
  assert.match(src, /aria-label=\{`\$\{title\}, Draft`\}/);
  assert.match(src, /<\/SidebarLabel>\{' '\}/);

  // Inside a selected SidebarRow, bg-hairline-soft mixes 16% on-selected over
  // --color-selected, dropping 10px text-muted-ink contrast below 4.5:1 in both
  // dark (3.36:1) and light (3.89:1) modes. Use semantic surface-soft instead.
  const badgeMatch = src.match(/<span className="([^"]+)">\s*Draft\s*<\/span>/);
  assert.ok(badgeMatch, 'Expected Draft badge span in draft-item.tsx');
  const badgeClasses = badgeMatch[1]!;
  assert.ok(
    !badgeClasses.includes('bg-hairline-soft'),
    `Draft badge must not use bg-hairline-soft: ${badgeClasses}`,
  );

  assert.ok(
    badgeClasses.includes('bg-surface-soft') &&
      badgeClasses.includes('text-muted-ink'),
    `Draft badge should use semantic bg-surface-soft and text-muted-ink: ${badgeClasses}`,
  );
});

test('ModelEffortPicker trigger aria-label includes visible route and auth badge text on desktop and mobile', () => {
  const src = read('components/model-effort-picker.tsx');

  // Both desktop and mobile triggers render triggerLabel, optional RouteTag,
  // and optional ModelAuthBadge (e.g. "Local" / "API key"). The aria-label must
  // include those visible pieces in order without inserting "via" between them.
  assert.doesNotMatch(src, /via \$\{triggerRoute\}/);
  const triggerAriaUses = src.match(/aria-label=\{triggerAriaLabel\}/g) ?? [];
  assert.equal(
    triggerAriaUses.length,
    2,
    'Expected both mobile and desktop ModelEffortPicker triggers to use triggerAriaLabel',
  );

  assert.match(
    src,
    /const triggerAriaLabel = \[\s*'Model',\s*triggerLabel,\s*triggerRoute,\s*triggerAuthBadge,\s*\]/,
  );

  assert.equal(
    (src.match(/<ModelAuthBadge\s+badge=\{triggerAuthBadge\}/g) ?? []).length,
    2,
    'Expected ModelAuthBadge in both mobile and desktop triggers',
  );

  assert.equal(
    (src.match(/\{' '\}\s*<ModelAuthBadge\s+badge=\{triggerAuthBadge\}/g) ?? [])
      .length,
    2,
    'Expected a DOM space before ModelAuthBadge in both mobile and desktop triggers',
  );
});
