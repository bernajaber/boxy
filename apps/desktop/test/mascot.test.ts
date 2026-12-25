/// <reference lib="dom" />
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {before, describe, it} from 'node:test';

import {createElement, type ComponentType} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';

const RENDERER = join(import.meta.dirname, '..', 'src', 'renderer', 'src');
const theme = readFileSync(join(RENDERER, 'styles/theme.css'), 'utf8');

interface MascotProps {
  animated?: boolean;
  expression?: 'default' | 'sleepy' | 'worried' | 'thinking';
}

// By path, since the tests are type-checked without JSX.
let Mascot: ComponentType<MascotProps>;

before(async () => {
  ({Mascot} = (await import(join(RENDERER, 'components/mascot.tsx'))) as {
    Mascot: ComponentType<MascotProps>;
  });
});

const render = (props: MascotProps) =>
  renderToStaticMarkup(createElement(Mascot, props));

describe('Mascot', () => {
  it('comes to rest on idle screens, so it does not keep redrawing the window', () => {
    for (const expression of ['default', 'sleepy', 'worried'] as const) {
      const html = render({expression});

      assert.match(html, /animate-\[mascot-float_\S+_\d+\]/, expression);
      assert.doesNotMatch(html, /infinite|mascot-thinking/, expression);
    }
  });

  it('keeps hopping while the agent works', () => {
    assert.match(
      render({expression: 'thinking', animated: false}),
      /mascot-thinking/,
    );

    assert.match(theme, /\.mascot-thinking \{[^}]*mascot-hop[^;}]*infinite/);
  });
});
