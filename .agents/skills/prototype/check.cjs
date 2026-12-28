// Serves a preview folder through a privileged custom scheme with the same headers as Boxy's handlePreviews, in a
// sandboxed iframe, and prints what the frame reported: stylesheets, whether Tailwind's layout utilities apply, the body
// font and load errors. From apps/desktop:
//   pnpm exec electron --no-sandbox --user-data-dir=$TMPDIR/preview-check ../../.agents/skills/prototype/check.cjs <out-dir>
// Checks index.html; pass a page as a second argument to check another one.
const {app, BrowserWindow, protocol} = require('electron');
const {readFile} = require('node:fs/promises');
const {extname, join} = require('node:path');

const [root, page = 'index.html'] = process.argv.slice(
  process.argv.findIndex(a => a.endsWith('check.cjs')) + 1,
);

const SCHEME = 'werk-preview';
const types = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

const CSP = `default-src ${SCHEME}: data: blob: 'unsafe-inline' 'unsafe-eval'`;
const DIAG = `<script>
  for (const name of ["localStorage", "sessionStorage"]) {
    try { window[name]; } catch {
      const items = new Map();
      Object.defineProperty(window, name, { configurable: true, value: {
        get length() { return items.size; }, key: (i) => [...items.keys()][i] ?? null,
        getItem: (k) => (items.has(String(k)) ? items.get(String(k)) : null),
        setItem: (k, v) => void items.set(String(k), String(v)), removeItem: (k) => void items.delete(String(k)),
        clear: () => items.clear() } });
    }
  }
  const out = [];
  addEventListener("error", (e) => out.push("error: " + (e.message || e.target?.src || e.target?.href)), true);
  setTimeout(() => {
    out.push("sheets: " + document.styleSheets.length);
    for (const s of document.styleSheets) { let n = "?"; try { n = s.cssRules.length; } catch (e) { n = "unreadable " + e.message; } out.push("  " + s.href + " rules=" + n); }
    for (const el of [...document.querySelectorAll(".flex")].slice(0, 3)) out.push("flex el display=" + getComputedStyle(el).display);
    out.push("flex count " + document.querySelectorAll(".flex").length);
    out.push("body font " + getComputedStyle(document.body).fontFamily);
    parent.postMessage(out.join("\\n"), "*");
  }, 3000);
</script>`;

protocol.registerSchemesAsPrivileged([
  {
    scheme: SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
    },
  },
]);

app.disableHardwareAcceleration();
app.whenReady().then(async () => {
  protocol.handle(SCHEME, async req => {
    const url = new URL(req.url);

    if (url.pathname === '/harness') {
      return new Response(
        `<pre id=o>waiting</pre><iframe sandbox="allow-scripts allow-forms" src="${SCHEME}://frame/${page}" width=900 height=700></iframe><script>addEventListener("message", (e) => { document.getElementById("o").textContent = e.data; });</script>`,
        {headers: {'content-type': 'text/html'}},
      );
    }

    const file = join(root, decodeURIComponent(url.pathname));
    const body = await readFile(file).catch(() => null);
    if (!body) return new Response('nf', {status: 404});
    const type = types[extname(file)] ?? 'application/octet-stream';
    const headers = {
      'content-type': type,
      'content-security-policy': CSP,
      'access-control-allow-origin': '*',
      'cache-control': 'no-store',
    };

    if (type.startsWith('text/html'))
      return new Response(
        body.toString('utf8').replace(/<head>/i, `<head>${DIAG}`),
        {headers},
      );

    return new Response(new Uint8Array(body), {headers});
  });

  const win = new BrowserWindow({show: false, width: 1000, height: 800});
  await win.loadURL(`${SCHEME}://host/harness`);
  await new Promise(r => setTimeout(r, 6000));
  console.log(
    await win.webContents.executeJavaScript(
      "document.getElementById('o').textContent",
    ),
  );

  app.quit();
});
