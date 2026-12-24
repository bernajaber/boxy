// Run on an isolated Mac account. With --from-zip and --to-zip, exercise a
// shipped client and the staged update without rebuilding either one. Without
// archives, retain the developer smoke test using two local builds.
import assert from 'node:assert/strict';
import {execFileSync, spawn} from 'node:child_process';
import {
  createReadStream,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {basename, dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';

import {filenames, verifyPackagedFeed} from './release-assets.mjs';
import {signedMacVersion} from './release-mac-metadata.mjs';
import {compareVersions} from './release-version.mjs';

const {values} = parseArgs({
  options: {
    'from-loop': {type: 'boolean'},
    'from-zip': {type: 'string'},
    'to-zip': {type: 'string'},
  },
});

const fromLoop = values['from-loop'];
const from = values['from-zip'];
const to = values['to-zip'];
assert(Boolean(from) === Boolean(to), 'Provide both --from-zip and --to-zip.');
const oldProductName = fromLoop ? 'n8n Loop' : 'Boxy';
const root = fileURLToPath(new URL('../apps/desktop/', import.meta.url));
const work = mkdtempSync(join(tmpdir(), 'werk-e2e-'));
const runDir = join(work, 'run');
const app = join(runDir, `${oldProductName}.app`);
let [OLD, NEW] = ['0.1.0', '0.1.1'];
const PORT = 8765;
const DEBUG_PORT = 9333;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const step = s => console.log(`\n▸ ${s}`);

const fail = s => {
  console.error(`\n✗ ${s}`);
  process.exit(1);
};

const run = (cmd, args) =>
  execFileSync(cmd, args, {
    cwd: root,
    env: {
      ...process.env,
      VITE_TELEMETRY_DISABLED: '1',
      N8N_WERK_RELEASE_BUILD: '0',
      N8N_LOOP_RELEASE_BUILD: '0',
      POSTHOG_ENABLE_IN_DEV: '0',
      VITE_POSTHOG_ENABLE_IN_DEV: '0',
    },
    stdio: ['ignore', 'ignore', 'inherit'],
  });

function packageVersion(v) {
  const isOldLoop = fromLoop && v === OLD;
  step(
    `Packaging ${v} as ${isOldLoop ? 'n8n Loop' : 'Boxy'} (signed, not notarized)`,
  );

  run('pnpm', [
    'exec',
    'electron-builder',
    '--mac',
    'zip',
    '--arm64',
    '--publish',
    'never',
    `-c.extraMetadata.version=${v}`,
    `-c.directories.output=${join(work, v)}`,
    '-c.mac.notarize=false',
    ...(isOldLoop
      ? [
          '-c.productName=n8n Loop',
          '-c.mac.artifactName=Loop-${version}-mac.${ext}',
        ]
      : []),
  ]);
}

mkdirSync(join(runDir, 'home', '.n8n-loop'), {recursive: true});
mkdirSync(join(runDir, 'data'), {recursive: true});
const marker = join(runDir, 'data', 'telemetry-disabled');
writeFileSync(marker, '1\n', 'utf8');

if (from) {
  step('Checking the previous and candidate signatures and the embedded feed');
  const check = join(work, 'candidate');
  run('ditto', ['-x', '-k', resolve(from), runDir]);
  run('ditto', ['-x', '-k', resolve(to), check]);
  const candidate = join(check, 'Boxy.app');
  OLD = signedMacVersion(app);
  NEW = signedMacVersion(candidate);
  assert(compareVersions(NEW, OLD) > 0, 'The update must be newer.');
  assert.equal(basename(to), filenames(NEW).zip);
  await verifyPackagedFeed(
    join(candidate, 'Contents/Resources/app-update.yml'),
  );

  rmSync(check, {recursive: true});
} else {
  step('Building the app');
  run('pnpm', ['exec', 'electron-vite', 'build']);
  packageVersion(OLD);
  packageVersion(NEW);
  execFileSync('ditto', [
    join(work, OLD, 'mac-arm64', `${oldProductName}.app`),
    app,
  ]);
}

const readPlist = key =>
  execFileSync('defaults', ['read', join(app, 'Contents/Info.plist'), key])
    .toString()
    .trim();

const version = () => readPlist('CFBundleShortVersionString');

step(`Serving ${NEW} on http://127.0.0.1:${PORT}`);
const assets = to ? dirname(resolve(to)) : join(work, NEW);
const {macFeed, zip, map} = filenames(NEW);
const server = createServer((req, res) => {
  const name = req.url.split('?')[0].slice(1);
  if (![macFeed, zip, map].includes(name)) return res.writeHead(404).end();
  const file = join(assets, name);

  try {
    res.writeHead(200, {'content-length': statSync(file).size});
    createReadStream(file).pipe(res);
  } catch {
    res.writeHead(404).end();
  }
}).listen(PORT, '127.0.0.1');

step(`Launching test copy of ${oldProductName} ${version()}`);
const child = spawn(
  join(app, `Contents/MacOS/${oldProductName}`),
  [
    `--user-data-dir=${join(runDir, 'data')}`,
    `--remote-debugging-port=${DEBUG_PORT}`,
    // Extra Chromium flags, e.g. "--no-sandbox --disable-gpu" inside a sandboxed agent.
    ...(process.env.E2E_ELECTRON_ARGS?.split(' ').filter(Boolean) ?? []),
  ],
  {
    env: {
      ...process.env,
      HOME: join(runDir, 'home'),
      WERK_UPDATE_FEED: `http://127.0.0.1:${PORT}`,
      LOOP_UPDATE_FEED: `http://127.0.0.1:${PORT}`,
      LOOP_UPDATE_FIRST_CHECK_MS: '2000',
      TELEMETRY_DISABLED: '1',
      DO_NOT_TRACK: '1',
      WERK_TEST: '1',
    },
    stdio: 'ignore',
  },
);

async function evaluate(expression) {
  const pages = await (
    await fetch(`http://127.0.0.1:${DEBUG_PORT}/json`)
  ).json();

  const ws = new WebSocket(
    pages.find(p => p.type === 'page').webSocketDebuggerUrl,
  );

  await new Promise(r => (ws.onopen = r));
  ws.send(
    JSON.stringify({
      id: 1,
      method: 'Runtime.evaluate',
      params: {expression, awaitPromise: true, returnByValue: true},
    }),
  );

  const reply = await new Promise(
    r => (ws.onmessage = m => r(JSON.parse(m.data))),
  );

  ws.close();

  return reply.result?.result?.value;
}

step('Waiting for the update to download');
let state;

for (let i = 0; i < 60 && state?.status !== 'ready'; i++) {
  await sleep(2000);
  state = await evaluate(
    '(window.n8nWerk ?? window.n8nLoop).updateState()',
  ).catch(() => undefined);

  if (state?.status === 'error') fail(`Updater error: ${state.error}`);
}

if (state?.status !== 'ready')
  fail(`Never became ready; last state ${JSON.stringify(state)}`);
console.log(`  ${JSON.stringify(state)}`);

const toast = await evaluate(
  `[...document.querySelectorAll('[data-sonner-toast]')].map(t => ({text: t.innerText, close: !!t.querySelector('[data-close-button]')}))`,
);

if (!toast?.[0]?.text.includes(`${NEW} is ready`) || !toast[0].close)
  fail(`Notification missing or not dismissible: ${JSON.stringify(toast)}`);
console.log(`  notification: ${toast[0].text.replace(/\n/g, ' | ')}`);

step('Clicking Restart');
await evaluate('(window.n8nWerk ?? window.n8nLoop).updateInstall()').catch(
  () => undefined,
);

await new Promise(r => (child.exitCode !== null ? r() : child.once('exit', r)));
for (let i = 0; i < 30 && version() !== NEW; i++) await sleep(1000);
server.close();

const after = version();

// The relaunched copy has no test flags; close it.
try {
  execFileSync('pkill', ['-f', join(app, 'Contents/MacOS')], {stdio: 'ignore'});
} catch {
  // Not running.
}

if (after !== NEW) fail(`App on disk is still ${after} after restarting`);
assert.equal(readFileSync(marker, 'utf8'), '1\n', 'The test profile changed.');
if (from) assert.equal(signedMacVersion(app), NEW);
const afterName = readPlist('CFBundleName');
const afterExec = readPlist('CFBundleExecutable');
console.log(
  `\n✓ Updated ${oldProductName} ${OLD} → ${afterName} ${after} (exec: ${afterExec}): check, download, notification and restart-to-install all work.`,
);

rmSync(work, {recursive: true, force: true});
