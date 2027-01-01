import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {readFile, writeFile} from 'node:fs/promises';
import {basename, join} from 'node:path';

import {parseDocument} from 'yaml';

const APPLE_TEAM_ID_PATTERN = /^[A-Z0-9]{10}$/;

export function macSigningRequirement(teamId = process.env.APPLE_TEAM_ID) {
  const resolved = typeof teamId === 'string' ? teamId.trim() : '';

  if (!resolved) {
    throw new Error(
      'APPLE_TEAM_ID is required to verify the signed macOS app.',
    );
  }

  if (!APPLE_TEAM_ID_PATTERN.test(resolved)) {
    throw new Error(
      'Invalid APPLE_TEAM_ID: expected a 10-character uppercase alphanumeric Apple Developer Team ID.',
    );
  }

  return `identifier "com.bernajaber.boxy" and anchor apple generic and certificate leaf[subject.OU] = "${resolved}"`;
}

// Squirrel.Mac requires the bundle identity and Developer ID team of the
// installed copy. Check these before testing or shipping.
export function signedMacVersion(app, options = {}) {
  const {teamId = process.env.APPLE_TEAM_ID, exec = execFileSync} =
    typeof options === 'string' ? {teamId: options} : options;

  const requirement = macSigningRequirement(teamId);

  exec('codesign', [
    '--verify',
    '--deep',
    '--strict',
    `-R=${requirement}`,
    app,
  ]);

  return exec(
    'plutil',
    [
      '-extract',
      'CFBundleShortVersionString',
      'raw',
      '-o',
      '-',
      join(app, 'Contents/Info.plist'),
    ],
    {encoding: 'utf8'},
  ).trim();
}

async function fileMetadata(path) {
  const hash = createHash('sha512');
  let size = 0;

  for await (const chunk of createReadStream(path)) {
    hash.update(chunk);
    size += chunk.length;
  }

  if (!size) throw new Error(`Empty release file ${path}`);

  return {size, sha512: hash.digest('base64')};
}

// Electron Builder writes latest-mac.yml before stapling changes the DMG bytes.
export async function finalizeMacMetadata({manifest, version, dmg, zip}) {
  const document = parseDocument(await readFile(manifest, 'utf8'));
  if (document.errors.length) throw document.errors[0];
  const info = document.toJS();

  if (info?.version !== version || !Array.isArray(info.files)) {
    throw new Error(`Expected update metadata for ${version} in ${manifest}`);
  }

  const dmgIndex = info.files.findIndex(file => file?.url === basename(dmg));
  const zipEntry = info.files.find(file => file?.url === basename(zip));

  if (dmgIndex < 0 || !zipEntry || info.files.length !== 2) {
    throw new Error(
      `Expected one DMG and one ZIP for ${version} in ${manifest}`,
    );
  }

  // The updater uses the ZIP. Its entry and legacy top-level fields must still match.
  const archive = await fileMetadata(zip);

  if (
    zipEntry.size !== archive.size ||
    zipEntry.sha512 !== archive.sha512 ||
    info.path !== zipEntry.url ||
    info.sha512 !== archive.sha512
  ) {
    throw new Error(`ZIP metadata in ${manifest} does not match ${zip}`);
  }

  const stapled = await fileMetadata(dmg);
  document.setIn(['files', dmgIndex, 'size'], stapled.size);
  document.setIn(['files', dmgIndex, 'sha512'], stapled.sha512);
  await writeFile(manifest, document.toString({lineWidth: 0}));
}
