import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {basename, join} from 'node:path';
import {test} from 'node:test';

import {parse, stringify} from 'yaml';

import {
  finalizeMacMetadata,
  signedMacVersion,
} from './release-mac-metadata.mjs';

const sha512 = bytes => createHash('sha512').update(bytes).digest('base64');

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'loop-mac-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const manifest = join(dir, 'latest-mac.yml');
  const zip = join(dir, 'Loop-1.2.3-mac.zip');
  const dmg = join(dir, 'Loop-1.2.3-mac.dmg');
  writeFileSync(zip, 'zip');
  writeFileSync(dmg, 'dmg with notarization ticket');

  const info = {
    version: '1.2.3',
    files: [
      {url: basename(zip), size: 3, sha512: sha512('zip')},
      {url: basename(dmg), size: 3, sha512: sha512('dmg')},
    ],
    path: basename(zip),
    sha512: sha512('zip'),
    releaseDate: '2026-12-18T00:42:06.909Z',
  };

  writeFileSync(manifest, stringify(info));

  return {files: {manifest, zip, dmg, version: info.version}, info};
}

test('replaces only the DMG size and SHA-512 with the final bytes', async t => {
  const {files, info} = fixture(t);
  await finalizeMacMetadata(files);
  const bytes = readFileSync(files.dmg);
  info.files[1].size = bytes.length;
  info.files[1].sha512 = sha512(bytes);
  assert.deepEqual(parse(readFileSync(files.manifest, 'utf8')), info);
});

test('rejects a modified ZIP even when its size is unchanged', async t => {
  const {files} = fixture(t);
  const original = readFileSync(files.manifest, 'utf8');
  writeFileSync(files.zip, 'bad');
  await assert.rejects(finalizeMacMetadata(files), /ZIP metadata/);
  assert.equal(readFileSync(files.manifest, 'utf8'), original);
});

test('rejects stale, incomplete or conflicting update metadata', async t => {
  const {files, info} = fixture(t);
  const [zip, dmg] = info.files;

  for (const change of [
    {version: '1.2.2'},
    {files: [zip]},
    {files: [zip, dmg, dmg]},
    {files: [zip, {...dmg, url: 'other.dmg'}]},
    {files: [{...zip, size: 10}, dmg]},
    {sha512: 'wrong'},
    {path: dmg.url},
  ]) {
    const original = stringify({...info, ...change});
    writeFileSync(files.manifest, original);
    await assert.rejects(finalizeMacMetadata(files), /latest-mac\.yml/);
    assert.equal(readFileSync(files.manifest, 'utf8'), original);
  }
});

test('refuses to publish an empty DMG', async t => {
  const {files} = fixture(t);
  writeFileSync(files.dmg, '');
  await assert.rejects(finalizeMacMetadata(files), /Empty release file/);
});

test('signedMacVersion parameterizes the Apple Developer Team ID via APPLE_TEAM_ID', t => {
  const previousTeamId = process.env.APPLE_TEAM_ID;
  t.after(() => {
    if (previousTeamId === undefined) delete process.env.APPLE_TEAM_ID;
    else process.env.APPLE_TEAM_ID = previousTeamId;
  });

  process.env.APPLE_TEAM_ID = 'ABCDE12345';
  const calls = [];

  const exec = (cmd, args) => {
    calls.push({cmd, args});

    return cmd === 'plutil' ? '1.2.3\n' : '';
  };

  assert.equal(signedMacVersion('/tmp/Boxy.app', exec), '1.2.3');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].cmd, 'codesign');
  assert.deepEqual(calls[0].args, [
    '--verify',
    '--deep',
    '--strict',
    '-R=identifier "com.bernajaber.boxy" and anchor apple generic and certificate leaf[subject.OU] = "ABCDE12345"',
    '/tmp/Boxy.app',
  ]);

  assert.equal(calls[1].cmd, 'plutil');

  process.env.APPLE_TEAM_ID = ' ZYXWV98765 ';
  calls.length = 0;
  assert.equal(signedMacVersion('/tmp/Boxy.app', exec), '1.2.3');
  assert.match(calls[0].args[3], /subject\.OU] = "ZYXWV98765"/);
});

test('signedMacVersion rejects missing or invalid APPLE_TEAM_ID before invoking codesign', t => {
  const previousTeamId = process.env.APPLE_TEAM_ID;
  t.after(() => {
    if (previousTeamId === undefined) delete process.env.APPLE_TEAM_ID;
    else process.env.APPLE_TEAM_ID = previousTeamId;
  });

  let calls = 0;

  const exec = () => {
    calls++;

    return '1.2.3\n';
  };

  for (const missing of [undefined, '', '   ']) {
    if (missing === undefined) delete process.env.APPLE_TEAM_ID;
    else process.env.APPLE_TEAM_ID = missing;

    assert.throws(
      () => signedMacVersion('/tmp/Boxy.app', exec),
      /^Error: APPLE_TEAM_ID is required to verify the signed macOS app\.$/,
    );

    assert.equal(calls, 0);
  }

  for (const invalid of [
    'abcde12345',
    'SHORT123',
    'TOOLONG12345',
    'ABCDE1234"',
    'ABCDE" or true',
  ]) {
    process.env.APPLE_TEAM_ID = invalid;
    assert.throws(
      () => signedMacVersion('/tmp/Boxy.app', exec),
      /^Error: Invalid APPLE_TEAM_ID: expected a 10-character uppercase alphanumeric Apple Developer Team ID\.$/,
      `expected ${JSON.stringify(invalid)} to fail`,
    );

    assert.equal(calls, 0);
  }
});
