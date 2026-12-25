import assert from 'node:assert/strict';
import {globSync, readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {dirname, join, resolve} from 'node:path';
import {test} from 'node:test';

import {__unstable__loadDesignSystem} from 'tailwindcss';

const RENDERER = join(import.meta.dirname, '..', 'src', 'renderer', 'src');
const require = createRequire(import.meta.url);

/** The app's own theme, as the build loads it; packages' other stylesheets add no colours or type styles. */
function loadTheme() {
  const styles = join(RENDERER, 'styles');

  return __unstable__loadDesignSystem(
    readFileSync(join(styles, 'index.css'), 'utf8'),
    {
      base: styles,
      loadStylesheet: async (id, base) => {
        const path = id.startsWith('.')
          ? resolve(base, id)
          : id === 'tailwindcss'
            ? require.resolve('tailwindcss/index.css')
            : null;

        return {
          path: path ?? id,
          base: path ? dirname(path) : base,
          content: path ? readFileSync(path, 'utf8') : '',
        };
      },
    },
  );
}

/** Colour and type classes, with their variants (`hover:`) and opacity (`/60`). */
const STYLE_CLASS =
  /(?<![\w/.$-])(?:[a-z-]+:)*(?:bg|text|border|ring|divide|placeholder|type)-[a-z][a-z0-9-]*(?:\/(?:\d+|\[[^\]\s]+\]))?(?![\w./:$=([-])/g;

test('every colour and type class in the app has a style in the theme', async () => {
  const theme = await loadTheme();
  const unknown: string[] = [];
  let checked = 0;

  for (const file of globSync('**/*.tsx', {cwd: RENDERER})) {
    // What's inside brackets is CSS (`transition-[border-color]`), not a class.
    const source = readFileSync(join(RENDERER, file), 'utf8').replaceAll(
      /-\[[^\]\s]*\]/g,
      '-[]',
    );

    for (const [name] of source.matchAll(STYLE_CLASS)) {
      checked++;
      if (theme.candidatesToCss([name])[0] === null)
        unknown.push(`${file}: ${name}`);
    }
  }

  assert.ok(checked > 1000, `only ${checked} classes were found`);
  assert.deepEqual(unknown, []);
});
