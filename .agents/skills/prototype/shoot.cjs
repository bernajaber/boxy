// Loads each built page through a custom scheme (like Boxy's previews) and saves a 2x PNG of the window.
// From apps/desktop: pnpm exec electron --no-sandbox --user-data-dir=$TMPDIR/shoot <this file> <out dir> <png dir> page...
const {app, BrowserWindow, protocol} = require('electron');
const {readFile, writeFile, mkdir} = require('node:fs/promises');
const {extname, join} = require('node:path');

const args = process.argv.slice(
  process.argv.findIndex(a => a.endsWith('shoot.cjs')) + 1,
);

const [root, dest, ...pages] = args;
const SCHEME = 'werk-preview';
const types = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.woff2': 'font/woff2',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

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

// Each page gets its own window; closing one mustn't quit before the next opens.
app.on('window-all-closed', () => {});
app.whenReady().then(async () => {
  protocol.handle(SCHEME, async req => {
    const file = join(root, decodeURIComponent(new URL(req.url).pathname));
    const body = await readFile(file).catch(() => null);
    if (!body) return new Response('nf', {status: 404});

    return new Response(new Uint8Array(body), {
      headers: {
        'content-type': types[extname(file)] ?? 'application/octet-stream',
      },
    });
  });

  await mkdir(dest, {recursive: true});

  for (const page of pages) {
    const win = new BrowserWindow({
      show: false,
      width: 1440,
      height: 900,
      useContentSize: true,
      webPreferences: {zoomFactor: 1},
    });

    const errors = [];
    win.webContents.on('console-message', e => {
      if (
        (e.level === 'error' || e.level === 'warning') &&
        !e.message.includes('Security Warning')
      )
        errors.push(e.message);
    });

    await win
      .loadURL(`${SCHEME}://host/${page}.html`)
      .catch(e => errors.push(`load: ${e.message}`));

    await new Promise(r => setTimeout(r, 2500));
    const image = await win.webContents.capturePage();
    await writeFile(join(dest, `${page}.png`), image.toPNG());
    const text = await win.webContents.executeJavaScript(
      "document.body.innerText.replace(/\\s+/g, ' ').slice(0, 900)",
    );

    console.log(
      page,
      image.getSize(),
      errors.slice(0, 5).join('\n  '),
      '\n  text:',
      text,
    );

    win.destroy();
  }

  app.quit();
});
