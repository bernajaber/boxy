// Verify the Windows NSIS deliverable and unpacked native binaries (mirrors scripts/release-linux.mjs).
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {createReadStream, existsSync, readFileSync, statSync} from 'node:fs';
import {createRequire} from 'node:module';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

import {parse} from 'yaml';

import {verifyPackagedFeed} from './release-assets.mjs';

const desktop = fileURLToPath(new URL('../apps/desktop/', import.meta.url));
const {version} = JSON.parse(
  readFileSync(join(desktop, 'package.json'), 'utf8'),
);

const filename = `Boxy-${version}-setup.exe`;
const installer = join(desktop, 'dist', filename);
const blockmap = join(desktop, 'dist', `${filename}.blockmap`);
const info = parse(readFileSync(join(desktop, 'dist/latest.yml'), 'utf8'));

assert.equal(info.version, version);
assert.equal(info.path, filename);
assert.equal(info.files.length, 1);
const [file] = info.files;
assert.equal(file.url, filename);
assert.equal(file.size, statSync(installer).size);
assert.ok(
  existsSync(blockmap) && statSync(blockmap).size > 0,
  'Missing NSIS blockmap.',
);

const hash = createHash('sha512');
for await (const chunk of createReadStream(installer)) hash.update(chunk);
assert.equal(file.sha512, hash.digest('base64'));
assert.equal(info.sha512, file.sha512);

const unpacked = join(desktop, 'dist/win-unpacked');
const feed = join(unpacked, 'resources/app-update.yml');
await verifyPackagedFeed(feed);

// An app that names its publisher refuses unsigned updates, so only a signed build may name one.
const {publisherName} = parse(readFileSync(feed, 'utf8'));
const signed = process.env.WERK_SIGNED === '1';
assert.equal(publisherName !== undefined, signed);

if (signed) {
  const {verifySignature} = createRequire(join(desktop, 'package.json'))(
    'electron-updater/out/windowsExecutableCodeSignatureVerifier.js',
  );

  assert.equal(
    await verifySignature(publisherName, installer, console),
    null,
    'Installed apps would refuse this update.',
  );
}

const modules = join(unpacked, 'resources/app.asar.unpacked/node_modules');
const pg = join(modules, '@embedded-postgres/windows-x64');
assert.match(
  readFileSync(join(pg, 'dist/index.js'), 'utf8'),
  /app\.asar\.unpacked/,
);

assert.ok(
  existsSync(join(pg, 'native/bin/vcruntime140.dll')),
  'Missing bundled vcruntime140.dll beside embedded-postgres binaries.',
);

for (const binary of ['postgres.exe', 'initdb.exe', 'pg_ctl.exe']) {
  execFileSync(join(pg, 'native/bin', binary), ['--version'], {
    stdio: 'inherit',
  });
}

execFileSync(
  join(modules, '@vscode/ripgrep-win32-x64/bin/rg.exe'),
  ['--version'],
  {stdio: 'inherit'},
);

assert.ok(
  existsSync(join(modules, 'node-pty/prebuilds/win32-x64')),
  'Missing node-pty win32-x64 prebuilds.',
);

assert.ok(
  !existsSync(join(modules, 'node-pty/prebuilds/darwin-arm64')),
  'Unused darwin-arm64 node-pty prebuild should be stripped.',
);

console.log(`Verified Windows NSIS release assets for ${version}.`);
