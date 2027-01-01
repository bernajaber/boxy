/**
 * Built-in lightweight Werk UI stylesheet & Lucide icon primitives injected into sandboxed
 * HTML mod slots so mods match Werk's native Linear-style design language out of the box
 * without bundling 100 KB of boilerplate CSS or SVG icon maps.
 */

export const MOD_UI_KIT_CSS = `
.werk-btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;height:30px;padding:0 10px;border-radius:7px;border:1px solid var(--color-hairline,rgba(128,128,128,.2));background:var(--color-surface,transparent);color:var(--color-ink,inherit);font:500 12.5px/1 var(--font-sans,system-ui,sans-serif);cursor:pointer;transition:background .12s,border-color .12s,opacity .12s;user-select:none}
.werk-btn:hover:not(:disabled){background:var(--color-surface-soft,rgba(128,128,128,.12))}
.werk-btn:focus-visible{outline:2px solid var(--color-primary,#ff6d5a);outline-offset:1px}
.werk-btn:disabled{opacity:.45;cursor:not-allowed}
.werk-btn-primary{background:var(--color-primary,#ff6d5a);color:var(--color-on-primary,#fff);border-color:transparent}
.werk-btn-primary:hover:not(:disabled){filter:brightness(1.06);background:var(--color-primary,#ff6d5a)}
.werk-btn-ghost{background:transparent;border-color:transparent}
.werk-btn-danger{background:var(--color-error-soft,rgba(242,109,109,.14));color:var(--color-error-ink,#f26d6d);border-color:transparent}
.werk-btn-sm{height:24px;padding:0 8px;font-size:11.5px;border-radius:6px}
.werk-input,.werk-select,.werk-textarea{width:100%;border-radius:7px;border:1px solid var(--color-hairline,rgba(128,128,128,.2));background:var(--color-surface,transparent);color:var(--color-ink,inherit);font:400 12.5px/1.4 var(--font-sans,system-ui,sans-serif);padding:6px 10px;outline:none;transition:border-color .12s,box-shadow .12s}
.werk-input,.werk-select{height:30px;padding:0 10px}
.werk-input::placeholder,.werk-textarea::placeholder{color:var(--color-muted,#888)}
.werk-input:focus,.werk-select:focus,.werk-textarea:focus{border-color:var(--color-primary,#ff6d5a);box-shadow:0 0 0 2px color-mix(in srgb,var(--color-primary,#ff6d5a) 18%,transparent)}
.werk-card{border-radius:10px;border:1px solid var(--color-hairline,rgba(128,128,128,.18));background:var(--color-surface,transparent);padding:12px}
.werk-card-interactive{transition:background .12s,border-color .12s;cursor:pointer}
.werk-card-interactive:hover{background:var(--color-surface-soft,rgba(128,128,128,.08));border-color:color-mix(in srgb,var(--color-ink,#fff) 20%,transparent)}
.werk-badge{display:inline-flex;align-items:center;gap:4px;height:20px;padding:0 7px;border-radius:999px;font:500 11px/1 var(--font-sans,system-ui,sans-serif);background:var(--color-muted-soft,rgba(128,128,128,.12));color:var(--color-muted,#888)}
.werk-badge-good{background:var(--color-success-soft,rgba(61,214,140,.14));color:var(--color-success-ink,#3dd68c)}
.werk-badge-warn{background:var(--color-warning-soft,rgba(245,184,65,.14));color:var(--color-warning-ink,#f5b841)}
.werk-badge-bad{background:var(--color-error-soft,rgba(242,109,109,.14));color:var(--color-error-ink,#f26d6d)}
.werk-tabs{display:inline-flex;align-items:center;gap:2px;padding:3px;border-radius:8px;background:var(--color-surface-soft,rgba(128,128,128,.1))}
.werk-tab{height:26px;padding:0 10px;border:0;border-radius:6px;background:transparent;color:var(--color-muted,#888);font:500 12px/1 var(--font-sans,system-ui,sans-serif);cursor:pointer;transition:background .12s,color .12s}
.werk-tab:hover{color:var(--color-ink,inherit)}
.werk-tab[aria-selected="true"],.werk-tab.active{background:var(--color-surface,transparent);color:var(--color-ink,inherit);box-shadow:0 1px 2px rgba(0,0,0,.12)}
.werk-modal-backdrop{position:fixed;inset:0;z-index:50;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.5);backdrop-filter:blur(2px);padding:16px}
.werk-modal{width:min(520px,100%);max-height:85vh;overflow:auto;border-radius:12px;border:1px solid var(--color-hairline,rgba(128,128,128,.22));background:var(--color-surface,#1b1d20);color:var(--color-ink,inherit);padding:16px;box-shadow:0 16px 40px rgba(0,0,0,.35)}
.werk-empty{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:6px;padding:32px 16px;text-align:center;color:var(--color-muted,#888);font-size:12.5px}
.werk-skeleton{border-radius:6px;background:var(--color-muted-soft,rgba(128,128,128,.12));animation:werk-pulse 1.4s ease-in-out infinite}
@keyframes werk-pulse{0%,100%{opacity:.5}50%{opacity:1}}
.werk-kbd{display:inline-flex;align-items:center;padding:1px 5px;border-radius:4px;border:1px solid var(--color-hairline,rgba(128,128,128,.22));background:var(--color-surface-soft,rgba(128,128,128,.1));font:500 10.5px/1.3 var(--font-mono,monospace);color:var(--color-muted,#888)}
.werk-divider{height:1px;border:0;background:var(--color-hairline-soft,rgba(128,128,128,.12));margin:10px 0}
werk-icon{display:inline-flex;align-items:center;justify-content:center;vertical-align:middle;line-height:0}
`.trim();

/** Curated Lucide icon SVG inner paths (24x24 viewBox, stroke=currentColor) for HTML mods. */
const MOD_UI_KIT_ICONS: Record<string, string> = {
  activity:
    '<path d="M22 12h-2.48a2 2 0 0 0-1.93 1.46l-2.35 8.36a.25.25 0 0 1-.48 0L9.24 2.18a.25.25 0 0 0-.48 0l-2.35 8.36A2 2 0 0 1 4.49 12H2"/>',
  'alert-circle':
    '<circle cx="12" cy="12" r="10"/><line x1="12" x2="12" y1="8" y2="12"/><line x1="12" x2="12.01" y1="16" y2="16"/>',
  'alert-triangle':
    '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/>',
  'arrow-right': '<path d="M5 12h14"/><path d="m12 5 7 7-7 7"/>',
  bell: '<path d="M10.268 21a2 2 0 0 0 3.464 0"/><path d="M3.262 15.326A1 1 0 0 0 4 17h16a1 1 0 0 0 .74-1.673C19.41 13.956 18 12.499 18 8A6 6 0 0 0 6 8c0 4.499-1.411 5.956-2.738 7.326"/>',
  bot: '<path d="M12 8V4H8"/><rect width="16" height="12" x="4" y="8" rx="2"/><path d="M2 14h2"/><path d="M20 14h2"/><path d="M15 13v2"/><path d="M9 13v2"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  'check-circle':
    '<path d="M21.801 10A10 10 0 1 1 17 3.335"/><path d="m9 11 3 3L22 4"/>',
  'chevron-down': '<path d="m6 9 6 6 6-6"/>',
  'chevron-right': '<path d="m9 18 6-6-6-6"/>',
  clock:
    '<circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>',
  code: '<polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/>',
  copy: '<rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>',
  database:
    '<ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M3 5V19A9 3 0 0 0 21 19V5"/><path d="M3 12A9 3 0 0 0 21 12"/>',
  'external-link':
    '<path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>',
  file: '<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/>',
  filter: '<polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3"/>',
  folder:
    '<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>',
  'git-branch':
    '<line x1="6" x2="6" y1="3" y2="15"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M18 9a9 9 0 0 1-9 9"/>',
  globe:
    '<circle cx="12" cy="12" r="10"/><path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20"/><path d="M2 12h20"/>',
  inbox:
    '<polyline points="22 12 16 12 14 15 10 15 8 12 2 12"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/>',
  info: '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/>',
  layers:
    '<path d="m12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83Z"/><path d="m22 17.65-9.17 4.16a2 2 0 0 1-1.66 0L2 17.65"/><path d="m22 12.65-9.17 4.16a2 2 0 0 1-1.66 0L2 12.65"/>',
  link: '<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>',
  list: '<path d="M3 12h.01"/><path d="M3 18h.01"/><path d="M3 6h.01"/><path d="M8 12h13"/><path d="M8 18h13"/><path d="M8 6h13"/>',
  loader:
    '<path d="M12 2v4"/><path d="m16.2 7.8 2.9-2.9"/><path d="M18 12h4"/><path d="m16.2 16.2 2.9 2.9"/><path d="M12 18v4"/><path d="m4.9 19.1 2.9-2.9"/><path d="M2 12h4"/><path d="m4.9 4.9 2.9 2.9"/>',
  'message-square':
    '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>',
  play: '<polygon points="6 3 20 12 6 21 6 3"/>',
  plus: '<path d="M5 12h14"/><path d="M12 5v14"/>',
  'refresh-cw':
    '<path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M8 16H3v5"/>',
  search: '<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>',
  send: '<path d="M14.536 21.686a.5.5 0 0 0 .937-.024l6.5-19a.496.496 0 0 0-.635-.635l-19 6.5a.5.5 0 0 0-.024.937l7.93 3.18a2 2 0 0 1 1.112 1.11z"/><path d="m21.854 2.147-10.94 10.939"/>',
  settings:
    '<path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/>',
  sliders:
    '<line x1="4" x2="4" y1="21" y2="14"/><line x1="4" x2="4" y1="10" y2="3"/><line x1="12" x2="12" y1="21" y2="12"/><line x1="12" x2="12" y1="8" y2="3"/><line x1="20" x2="20" y1="21" y2="16"/><line x1="20" x2="20" y1="12" y2="3"/><line x1="2" x2="6" y1="14" y2="14"/><line x1="10" x2="14" y1="8" y2="8"/><line x1="18" x2="22" y1="16" y2="16"/>',
  sparkles:
    '<path d="M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z"/>',
  terminal:
    '<polyline points="4 17 10 11 4 5"/><line x1="12" x2="20" y1="19" y2="19"/>',
  'trash-2':
    '<path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/><line x1="10" x2="10" y1="11" y2="17"/><line x1="14" x2="14" y1="11" y2="17"/>',
  user: '<path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/>',
  workflow:
    '<rect width="8" height="8" x="3" y="3" rx="2"/><path d="M7 11v4a2 2 0 0 0 2 2h4"/><rect width="8" height="8" x="13" y="13" rx="2"/>',
  wrench:
    '<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/>',
  x: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
  zap: '<path d="M4 14a1 1 0 0 1-.78-1.63l9.9-10.2a.5.5 0 0 1 .86.46l-1.92 6.02A1 1 0 0 0 13 10h7a1 1 0 0 1 .78 1.63l-9.9 10.2a.5.5 0 0 1-.86-.46l1.92-6.02A1 1 0 0 0 11 14z"/>',
};

const FALLBACK_ICON =
  '<rect width="7" height="7" x="14" y="3" rx="1"/><path d="M10 21V8a1 1 0 0 0-1-1H4a1 1 0 0 0-1 1v12a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-5a1 1 0 0 0-1-1H3"/>';

/** Generates the inline script that adds `window.n8nWerkMod.icon(name, opts)` and `<werk-icon>`. */
export function buildModUiKitScript(): string {
  const iconsJson = JSON.stringify(MOD_UI_KIT_ICONS).replace(/</g, '\\u003c');
  const fallbackJson = JSON.stringify(FALLBACK_ICON).replace(/</g, '\\u003c');

  return `(function(){
  var ICONS = ${iconsJson};
  var FALLBACK = ${fallbackJson};
  function renderIcon(name, opts) {
    var key = String(name || '').trim().toLowerCase();
    var body = Object.prototype.hasOwnProperty.call(ICONS, key) ? ICONS[key] : FALLBACK;
    var size = (opts && Number(opts.size)) || 14;
    var cls = opts && opts.className ? ' class="' + String(opts.className).replace(/"/g, '&quot;') + '"' : '';
    return '<svg xmlns="http://www.w3.org/2000/svg" width="' + size + '" height="' + size + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"' + cls + '>' + body + '</svg>';
  }
  if (window.n8nWerkMod) {
    window.n8nWerkMod.icon = renderIcon;
  }
  if (typeof customElements !== 'undefined' && !customElements.get('werk-icon')) {
    customElements.define('werk-icon', class extends HTMLElement {
      static get observedAttributes() { return ['name', 'size']; }
      connectedCallback() { this._draw(); }
      attributeChangedCallback() { this._draw(); }
      _draw() {
        var name = this.getAttribute('name') || '';
        var size = Number(this.getAttribute('size') || 14);
        this.innerHTML = renderIcon(name, { size: size });
      }
    });
  }
})();`;
}
