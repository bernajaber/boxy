/**
 * Self-contained HTML page shown in the browser tab when an OAuth redirect returns to n8n Werk
 * (local loopback for desktop/CLI or the cloud host callback). Uses n8n Werk's light/dark palette,
 * strips query params from the address bar so authorization codes aren't left in browser history,
 * and requires no external assets.
 */

export interface OAuthCallbackPageOptions {
  /** Whether sign-in succeeded. */
  ok: boolean;
  /** Name of the service just signed in to (e.g. "Gmail", "Linear"); omitted for n8n Werk account sign-in. */
  service?: string;
  /** Optional icon URL (data:image/* or https://) for the service tile. */
  serviceIcon?: string;
  /** Provider error message when `ok` is false, if one came back. */
  error?: string;
  /** Where the user should return (default: "n8n Werk"). */
  returnTo?: string;
}

const MASCOT =
  '<g stroke-linejoin="round" stroke-width="3"><path d="M12 24 5 14 24 11 31 23Z" fill="#FDBA74" stroke="#FDBA74"/><path d="M52 24 59 14 40 11 33 23Z" fill="#FDBA74" stroke="#FDBA74"/></g><rect x="9" y="23" width="46" height="34" rx="8" fill="#F97316"/><ellipse cx="24" cy="38" rx="3.4" ry="4.4" fill="#431407"/><ellipse cx="40" cy="38" rx="3.4" ry="4.4" fill="#431407"/><path d="M27.5 46.5Q32 50.5 36.5 46.5" fill="none" stroke="#431407" stroke-width="2.8" stroke-linecap="round"/>';

const FAVICON = `data:image/svg+xml;base64,${Buffer.from(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">${MASCOT}</svg>`,
).toString('base64')}`;

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeIconUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  const trimmed = url.trim();
  if (/^data:image\/[a-z0-9.+-]+;base64,/i.test(trimmed)) return trimmed;
  if (/^https:\/\//i.test(trimmed)) return trimmed;

  return undefined;
}

export function oauthCallbackPage({
  ok,
  service,
  serviceIcon,
  error,
  returnTo = 'Boxy',
}: OAuthCallbackPageOptions): string {
  const cleanService = service?.trim() || undefined;
  const cleanIcon = safeIconUrl(serviceIcon);
  const cleanError = error?.trim() || undefined;
  const safeReturnTo = escapeHtml(returnTo);

  let pageTitle = 'Sign-in failed · Boxy';
  let heading = "Sign-in didn't finish";
  let body = `Return to ${safeReturnTo} to try again.`;

  if (ok) {
    pageTitle = cleanService
      ? `Signed in to ${cleanService} · Boxy`
      : 'Signed in · Boxy';

    heading = cleanService
      ? `Signed in to ${escapeHtml(cleanService)}`
      : 'Signed in to Boxy';

    body = `You can close this tab and return to ${safeReturnTo}.`;
  } else if (cleanService) {
    body = `Couldn't complete sign-in to ${escapeHtml(cleanService)}. Return to ${safeReturnTo} to try again.`;
  }

  const errorBlock =
    !ok && cleanError ? `<p class="detail">${escapeHtml(cleanError)}</p>` : '';

  const statusGlyph = ok
    ? '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M3.5 8.4L6.6 11.4L12.5 4.8" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>'
    : '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M4.8 4.8L11.2 11.2M11.2 4.8L4.8 11.2" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg>';

  const loopGlyph = `<svg class="loop-mark" viewBox="0 0 64 64" aria-hidden="true">${MASCOT}</svg>`;

  let visual: string;

  if (cleanService) {
    const initial = escapeHtml(cleanService.slice(0, 1).toUpperCase());
    const serviceContent = cleanIcon
      ? `<img class="service-img" src="${escapeHtml(cleanIcon)}" alt="${escapeHtml(cleanService)}">`
      : `<span class="monogram" aria-hidden="true">${initial}</span>`;

    visual = `<div class="pair">
    <div class="tile tile-loop" title="Boxy">${loopGlyph}</div>
    <div class="bridge" aria-hidden="true">
      <span class="line"></span>
      <span class="status-dot">${statusGlyph}</span>
      <span class="line"></span>
    </div>
    <div class="tile tile-service" title="${escapeHtml(cleanService)}">${serviceContent}</div>
  </div>`;
  } else {
    visual = `<div class="solo">
    <div class="tile tile-loop tile-lg" title="Boxy">${loopGlyph}</div>
    <span class="status-dot status-corner" aria-hidden="true">${statusGlyph}</span>
  </div>`;
  }

  const hint = ok
    ? '<p class="hint"><kbd id="close-key">⌘W</kbd> to close this tab</p>'
    : '';

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(pageTitle)}</title>
<link rel="icon" href="${FAVICON}">
<style>
  :root {
    color-scheme: light dark;
    --canvas: oklch(95.5% 0.002 90);
    --surface: oklch(98.8% 0.001 90);
    --surface-soft: oklch(94.8% 0.002 90);
    --tile-bg: #ffffff;
    --tile-border: rgb(0 0 0 / 8%);
    --tile-shadow: 0 1px 2px rgb(0 0 0 / 5%), 0 6px 16px -4px rgb(0 0 0 / 8%);
    --ink: oklch(20.46% 0 89.88);
    --muted: oklch(46% 0 89.88);
    --hairline: rgb(0 0 0 / 9%);
    --brand: #EA4B71;
    --status-fill: ${ok ? 'oklch(58% 0.155 152)' : 'oklch(55% 0.185 23)'};
    --status-fg: #ffffff;
    --shadow: 0 1px 2px rgb(0 0 0 / 4%), 0 14px 36px -8px rgb(0 0 0 / 7%);
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --canvas: oklch(21.5% 0 89.88);
      --surface: oklch(27% 0 89.88);
      --surface-soft: oklch(32% 0 89.88);
      --tile-bg: oklch(33% 0 89.88);
      --tile-border: rgb(255 255 255 / 11%);
      --tile-shadow: inset 0 1px 0 rgb(255 255 255 / 7%), 0 8px 20px -6px rgb(0 0 0 / 45%);
      --ink: #ffffff;
      --muted: oklch(74% 0 89.88);
      --hairline: rgb(255 255 255 / 11%);
      --brand: #FF91AC;
      --status-fill: ${ok ? 'oklch(64% 0.155 152)' : 'oklch(60% 0.185 22)'};
      --status-fg: #ffffff;
      --shadow: 0 1px 2px rgb(0 0 0 / 28%), 0 20px 48px -12px rgb(0 0 0 / 45%);
    }
  }
  * { box-sizing: border-box; }
  html, body { height: 100%; margin: 0; }
  body {
    display: grid;
    place-items: center;
    padding: 24px;
    background: var(--canvas);
    color: var(--ink);
    font: 14px/1.5 -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", system-ui, sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  main {
    width: 100%;
    max-width: 380px;
    padding: 36px 28px 28px;
    border-radius: 16px;
    background: var(--surface);
    border: 1px solid var(--hairline);
    box-shadow: var(--shadow);
    text-align: center;
    animation: rise 220ms cubic-bezier(0.22, 1, 0.36, 1) both;
  }
  .pair {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    margin-bottom: 24px;
  }
  .solo {
    position: relative;
    display: inline-flex;
    margin-bottom: 24px;
  }
  .tile {
    width: 52px;
    height: 52px;
    border-radius: 14px;
    background: var(--tile-bg);
    border: 1px solid var(--tile-border);
    box-shadow: var(--tile-shadow);
    display: grid;
    place-items: center;
    flex-shrink: 0;
  }
  .tile-lg {
    width: 60px;
    height: 60px;
    border-radius: 16px;
  }
  .loop-mark {
    width: 34px;
    height: auto;
    color: var(--brand);
  }
  .tile-lg .loop-mark {
    width: 38px;
  }
  .service-img {
    width: 28px;
    height: 28px;
    object-fit: contain;
    border-radius: 5px;
  }
  .monogram {
    font-size: 20px;
    font-weight: 600;
    color: var(--ink);
    letter-spacing: -0.02em;
  }
  .bridge {
    display: flex;
    align-items: center;
    width: 60px;
  }
  .line {
    flex: 1;
    height: 1px;
    border-top: 1.5px dashed var(--hairline);
  }
  .status-dot {
    width: 24px;
    height: 24px;
    border-radius: 999px;
    background: var(--status-fill);
    color: var(--status-fg);
    display: grid;
    place-items: center;
    flex-shrink: 0;
    box-shadow: 0 0 0 3px var(--surface);
  }
  .status-dot svg {
    width: 13px;
    height: 13px;
  }
  .status-corner {
    position: absolute;
    right: -6px;
    bottom: -6px;
    width: 22px;
    height: 22px;
  }
  .status-corner svg {
    width: 12px;
    height: 12px;
  }
  h1 {
    margin: 0 0 8px;
    font-size: 18px;
    font-weight: 600;
    line-height: 1.3;
    letter-spacing: -0.02em;
  }
  .body {
    margin: 0;
    color: var(--muted);
    font-size: 13.5px;
    line-height: 1.5;
  }
  .detail {
    margin: 14px 0 0;
    padding: 10px 12px;
    border-radius: 8px;
    background: var(--surface-soft);
    border: 1px solid var(--hairline);
    color: var(--muted);
    font-size: 12.5px;
    line-height: 1.45;
    word-break: break-word;
  }
  .hint {
    margin: 22px 0 0;
    padding-top: 18px;
    border-top: 1px solid var(--hairline);
    color: var(--muted);
    font-size: 12px;
  }
  kbd {
    display: inline-block;
    padding: 1px 6px;
    margin-right: 4px;
    border-radius: 5px;
    background: var(--surface-soft);
    border: 1px solid var(--hairline);
    font: 500 11px/1.6 ui-monospace, SFMono-Regular, Menlo, monospace;
    color: var(--ink);
  }
  @keyframes rise {
    from { opacity: 0; transform: translateY(6px); }
    to { opacity: 1; transform: translateY(0); }
  }
  @media (prefers-reduced-motion: reduce) {
    main { animation: none; }
  }
</style>
</head>
<body>
<main>
  ${visual}
  <h1>${heading}</h1>
  <p class="body">${body}</p>
  ${errorBlock}
  ${hint}
</main>
<script>
  if (location.search) history.replaceState(null, '', location.pathname);
  var k = document.getElementById('close-key');
  if (k && !/Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent)) k.textContent = 'Ctrl+W';
</script>
</body>
</html>`;
}
