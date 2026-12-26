import {Script} from 'node:vm';

/**
 * The scripts the app's browser runs in a page for the agent's tools, the same whichever browser runs them: Electron's
 * built-in one or Playwright's (`loop` without the app).
 */

/** Turns what the user typed in the address bar into a URL: an address as is, anything else a search. */
export function toUrl(input: string): string {
  const text = input.trim();
  if (/^(https?|about|file):/i.test(text)) return text;
  if (/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i.test(text))
    return `http://${text}`;
  if (/^[^\s/]+\.[a-z]{2,}(:\d+)?(\/\S*)?$/i.test(text))
    return `https://${text}`;

  return `https://duckduckgo.com/?q=${encodeURIComponent(text)}`;
}

// Numbers what can be clicked or typed into, and returns the page's text with each one marked [ref].
// Refs are stored in an in-page Map/WeakMap (zero DOM mutations during walk, avoiding layout thrashing)
// from a monotonic per-tab counter, so they stay stable across reads and never collide across navigations.
export const readScript = (
  nextRef: number,
  selector?: string,
): string => `(() => {
  const SEL = 'a[href], button, input, textarea, select, [role=button], [role=link], [role=checkbox], [role=radio], [role=switch], [role=tab], [role=menuitem], [contenteditable=true], summary';
  let n = ${nextRef};
  const store = window.__loopRefs || (window.__loopRefs = { byId: new Map(), byEl: new WeakMap() });
  const hasCheckVis = typeof Element.prototype.checkVisibility === 'function';
  const visible = el => {
    if (hasCheckVis) {
      if (!el.checkVisibility({checkVisibilityCSS: true})) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 || r.height > 0;
    }
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) return false;
    const s = getComputedStyle(el);
    return s.visibility !== 'hidden' && s.display !== 'none';
  };
  const clean = s => String(s || '').trim().replace(/\\s+/g, ' ');
  const states = el => {
    const flags = [];
    const role = el.getAttribute('role');
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') flags.push('disabled');
    if (el.type === 'checkbox' || el.type === 'radio') {
      flags.push(el.checked ? 'checked' : 'unchecked');
    } else if (role === 'checkbox' || role === 'radio' || role === 'switch') {
      const ac = el.getAttribute('aria-checked');
      if (ac === 'true') flags.push('checked');
      else if (ac === 'false') flags.push('unchecked');
      else if (ac === 'mixed') flags.push('mixed');
    }
    const exp = el.getAttribute('aria-expanded');
    if (exp === 'true') flags.push('expanded');
    else if (exp === 'false') flags.push('collapsed');
    if (el.getAttribute('aria-selected') === 'true') flags.push('selected');
    if (el.getAttribute('aria-pressed') === 'true') flags.push('pressed');
    if (el.tagName === 'SUMMARY' && el.parentElement?.tagName === 'DETAILS') {
      flags.push(el.parentElement.open ? 'expanded' : 'collapsed');
    }
    return flags.length ? ' (' + flags.join(', ') + ')' : '';
  };
  const selectSummary = el => {
    const opts = [...el.options];
    const selected = opts.find(o => o.selected);
    const chosen = selected ? ' = "' + clean(selected.text).slice(0, 60) + '"' : '';
    const list = opts.slice(0, 12).map(o => clean(o.text).slice(0, 40)).filter(Boolean);
    const more = opts.length > 12 ? ', +' + (opts.length - 12) + ' more' : '';
    return chosen + (list.length ? ' [' + list.join(' | ') + more + ']' : '');
  };
  const label = el => {
    const t = el.tagName.toLowerCase();
    // The value names only a button: in a field it's what was typed, which for a password must stay on the page.
    const caption = /^(submit|button|reset)$/.test(el.type) ? el.value : clean([...(el.labels || [])].map(l => l.textContent).join(' '));
    const name = clean(el.getAttribute('aria-label') || el.textContent || caption || el.placeholder || el.title || el.alt || el.name || '').slice(0, 120);
    const st = states(el);
    if (t === 'a') return 'link "' + name + '"' + st;
    if (t === 'input') {
      const type = el.type || 'text';
      const val = el.value && type !== 'password' && type !== 'checkbox' && type !== 'radio' ? ' = "' + String(el.value).slice(0, 80) + '"' : '';
      return type + ' field "' + name + '"' + val + st;
    }
    if (t === 'textarea') {
      const val = el.value ? ' = "' + clean(el.value).slice(0, 80) + '"' : '';
      return 'text area "' + name + '"' + val + st;
    }
    if (t === 'select') return 'select "' + name + '"' + selectSummary(el) + st;
    return (el.getAttribute('role') || t) + ' "' + name + '"' + st;
  };
  const refOf = el => {
    const existing = store.byEl.get(el);
    if (existing) return existing;
    const ref = String(++n);
    store.byEl.set(el, ref);
    store.byId.set(ref, el);
    return ref;
  };
  const out = [];
  const walk = node => {
    if (node.nodeType === 3) {
      const text = node.textContent.replace(/\\s+/g, ' ');
      if (text.trim()) out.push(text);
      return;
    }
    if (node.nodeType !== 1) return;
    const el = node;
    const tag = el.tagName.toUpperCase();
    if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'TEMPLATE' || tag === 'SVG') return;
    const isVisible = visible(el);
    if (!isVisible && !el.matches('input, textarea, select')) return;
    const isDialog = (tag === 'DIALOG' && el.open) || el.getAttribute('role') === 'dialog' || el.getAttribute('role') === 'alertdialog';
    if (isDialog) {
      const title = clean(el.getAttribute('aria-label') || '');
      out.push('\\n[dialog' + (title ? ' "' + title.slice(0, 80) + '"' : '') + ']\\n');
      for (const child of el.childNodes) walk(child);
      if (el.shadowRoot) for (const child of el.shadowRoot.childNodes) walk(child);
      out.push('\\n[/dialog]\\n');
      return;
    }
    if (tag === 'DETAILS' && !el.open) {
      for (const child of el.childNodes) {
        if (child.nodeType === 1 && child.tagName === 'SUMMARY') walk(child);
      }
      out.push('\\n');
      return;
    }
    if (isVisible && el.matches(SEL)) {
      const ref = refOf(el);
      out.push(' [' + ref + '] ' + label(el) + ' ');
      return;
    }
    const block = /^(P|DIV|LI|TR|H[1-6]|SECTION|ARTICLE|HEADER|FOOTER|NAV|MAIN|FORM|TABLE|UL|OL|BR|HR)$/.test(tag);
    if (block) out.push('\\n');
    if (/^H[1-6]$/.test(tag)) out.push('#'.repeat(Number(tag[1])) + ' ');
    for (const child of el.childNodes) walk(child);
    if (el.shadowRoot) for (const child of el.shadowRoot.childNodes) walk(child);
    if (block) out.push('\\n');
  };
  const rootSel = ${selector ? JSON.stringify(selector) : 'null'};
  const root = rootSel ? document.querySelector(rootSel) : (document.body || document.documentElement);
  if (rootSel && !root) throw new Error('Nothing matches selector ' + rootSel + '.');
  if (root) walk(root);
  return {
    text: out.join('').replace(/[ \\t]+/g, ' ').replace(/ *\\n[\\n ]*/g, '\\n').trim(),
    nextRef: n,
  };
})()`;

export const findScript = (
  target: string,
  pageFirstRef: number,
  nextRef: number,
): string =>
  `(() => {
    const t = ${JSON.stringify(target)};
    const isNum = /^\\d+$/.test(t);
    const byId = window.__loopRefs?.byId;
    let el = isNum ? byId?.get(t) : document.querySelector(t);
    if (el && !el.isConnected) el = null;
    if (!el) {
      if (isNum) {
        const num = Number(t);
        if (num > 0 && num < ${pageFirstRef}) {
          throw new Error('Ref ' + t + ' is from a previous page; call browser_read to see the current page.');
        }
        if (num >= ${pageFirstRef} && num <= ${nextRef}) {
          throw new Error('Ref ' + t + ' is no longer on the page; call browser_read to see the current page.');
        }
        throw new Error('No element with ref ' + t + '. Call browser_read to see available refs.');
      }
      throw new Error('Nothing matches ' + t + '.');
    }
    el.scrollIntoView({block: 'center', inline: 'center'});
    return el;
  })()`;

/** A script as an expression to evaluate: the value of an expression, or what its statements return in an async body. */
export function evaluateExpression(script: string): string {
  // The line break ends a comment the script may close with.
  const expression = `(async () => (${script.trim().replace(/;+$/, '')}\n))()`;

  try {
    // Only compiled, to tell the two apart; it runs in the page.
    new Script(expression);

    return expression;
  } catch {
    return `(async () => { ${script}\n })()`;
  }
}
