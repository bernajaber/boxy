import type {MermaidConfig} from 'mermaid';

import {subscribeAccessibility} from './accessibility';
import {LruMap} from './lru-map';
import {getColorMode, subscribeTheme} from './theme';

/** What drawing a diagram gave: its SVG, or why it couldn't be drawn. */
export type MermaidResult = {svg: string} | {error: string};

/** Text settings of the diagram, both where Mermaid measures labels and where they're shown, so boxes fit their text. */
export const MERMAID_TEXT_CSS =
  'font-size:13px;line-height:1.5;font-weight:400;letter-spacing:normal;word-break:normal;overflow-wrap:normal;white-space:normal;text-align:start;direction:ltr;';

const TOKENS = [
  'surface',
  'surface-soft',
  'surface-card',
  'code-bg',
  'ink',
  'body',
  'muted',
  'muted-soft',
  'hairline',
  'hairline-strong',
  'warning-soft',
  'error-soft',
  'error-ink',
] as const;

interface Look {
  dark: boolean;
  font: string;
  colors: Record<(typeof TOKENS)[number], string>;
}

/** The theme's colours as #rrggbb over the code surface: Mermaid can't read var(), color-mix() or see-through ones. */
function readLook(): Look {
  const canvas = document.createElement('canvas');
  canvas.width = 1;
  canvas.height = 1;
  const ctx = canvas.getContext('2d', {willReadFrequently: true})!;
  const probe = document.createElement('i');
  document.body.append(probe);

  const css = (token: string) => {
    probe.style.color = `var(--color-${token})`;

    return getComputedStyle(probe).color;
  };

  const backdrop = css('code-bg');

  const hex = (token: string) => {
    for (const fill of [backdrop, css(token)]) {
      ctx.fillStyle = fill;
      ctx.fillRect(0, 0, 1, 1);
    }

    return `#${Array.from(ctx.getImageData(0, 0, 1, 1).data.slice(0, 3), v =>
      v.toString(16).padStart(2, '0'),
    ).join('')}`;
  };

  const colors = Object.fromEntries(
    TOKENS.map(token => [token, hex(token)]),
  ) as Look['colors'];

  probe.remove();

  return {
    dark: getColorMode() === 'dark',
    font: getComputedStyle(document.body).fontFamily,
    colors,
  };
}

const listeners = new Set<() => void>();
let watching = false;
let look: string | undefined;

/** The look diagrams are drawn in, as a string that changes only when a colour or the font does. */
export function mermaidLook(): string {
  return (look ??= JSON.stringify(readLook()));
}

export function subscribeMermaidLook(listener: () => void): () => void {
  if (!watching) {
    watching = true;

    const changed = () => {
      look = undefined;
      for (const l of listeners) l();
    };

    subscribeTheme(changed);
    subscribeAccessibility(changed);
  }

  listeners.add(listener);

  return () => {
    listeners.delete(listener);
  };
}

/** Mirrors the canvas kit's diagrams (packages/host/src/canvas/kit.js), so both look the same. */
function configFor({dark, font, colors: c}: Look): MermaidConfig {
  const node = dark ? c['surface-soft'] : c.surface;

  return {
    startOnLoad: false,
    // Diagrams come from agents and files: no scripts, no click handlers, labels sanitized.
    securityLevel: 'strict',
    // Throws instead of drawing Mermaid's own error picture into the page.
    suppressErrorRendering: true,
    theme: 'base',
    fontFamily: font,
    flowchart: {
      curve: 'basis',
      padding: 12,
      nodeSpacing: 40,
      rankSpacing: 52,
      diagramPadding: 8,
      subGraphTitleMargin: {top: 8, bottom: 4},
      htmlLabels: true,
      useMaxWidth: true,
      wrappingWidth: 220,
    },
    sequence: {useMaxWidth: true},
    themeVariables: {
      darkMode: dark,
      fontFamily: font,
      fontSize: '13px',
      background: c['code-bg'],
      mainBkg: node,
      primaryColor: node,
      primaryBorderColor: c['hairline-strong'],
      nodeBorder: c['hairline-strong'],
      primaryTextColor: c.ink,
      nodeTextColor: c.ink,
      secondaryColor: c['surface-card'],
      tertiaryColor: c['surface-card'],
      lineColor: c['muted-soft'],
      defaultLinkColor: c['muted-soft'],
      arrowheadColor: c['muted-soft'],
      textColor: c.body,
      clusterBkg: c['surface-card'],
      clusterBorder: c.hairline,
      edgeLabelBackground: c['code-bg'],
      titleColor: c.muted,
      noteBkgColor: c['warning-soft'],
      noteTextColor: c.ink,
      noteBorderColor: c.hairline,
      actorBkg: node,
      actorBorder: c['hairline-strong'],
      actorTextColor: c.ink,
      actorLineColor: c['hairline-strong'],
      signalColor: c.ink,
      signalTextColor: c.body,
      labelBoxBkgColor: c['surface-card'],
      labelBoxBorderColor: c.hairline,
      errorBkgColor: c['error-soft'],
      errorTextColor: c['error-ink'],
    },
  };
}

/** Drawn diagrams by look and source, so scrolling back or reopening a thread shows them at once. */
const results = new LruMap<string, MermaidResult>(60);
const keyOf = (code: string, inLook: string) => `${inLook}\0${code}`;

export function drawnMermaid(
  code: string,
  inLook: string,
): MermaidResult | undefined {
  return results.get(keyOf(code, inLook));
}

let configured: string | undefined;
let drawings = 0;
let queue: Promise<unknown> = Promise.resolve();

async function draw(code: string, inLook: string): Promise<MermaidResult> {
  const key = keyOf(code, inLook);
  const drawn = results.get(key);
  if (drawn) return drawn;

  let mermaid: typeof import('mermaid').default;

  try {
    // Large, and most threads have no diagram: loaded with the first one. Not kept when it fails, so it's tried again.
    mermaid = (await import('mermaid')).default;
  } catch {
    return {error: "The diagram library didn't load."};
  }

  if (configured !== inLook) {
    mermaid.initialize(configFor(JSON.parse(inLook) as Look));
    configured = inLook;
  }

  // Mermaid measures labels in the page, out of sight, at the size they're shown.
  const stage = document.createElement('div');
  stage.setAttribute('aria-hidden', 'true');
  stage.style.cssText = `position:fixed;top:0;left:-10000px;width:800px;visibility:hidden;pointer-events:none;${MERMAID_TEXT_CSS}`;
  document.body.append(stage);
  let result: MermaidResult;

  try {
    await document.fonts.ready;
    const {svg} = await mermaid.render(`mermaid-${++drawings}`, code, stage);

    result = {svg};
  } catch (error) {
    result = {
      error: (error instanceof Error ? error.message : String(error)).trim(),
    };
  } finally {
    stage.remove();
  }

  results.set(key, result);

  return result;
}

/**
 * Draws one diagram at a time: Mermaid's settings are global, and a page of diagrams shouldn't start all at once. One
 * aborted before its turn is skipped, giving undefined, so a newer draft doesn't wait for those before it.
 */
export function drawMermaid(
  code: string,
  inLook: string,
  signal: AbortSignal,
): Promise<MermaidResult | undefined> {
  const next = queue.then(() =>
    signal.aborted ? undefined : draw(code, inLook),
  );

  queue = next.catch(() => {});

  return next;
}
