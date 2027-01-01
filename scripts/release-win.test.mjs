import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';

import {parse} from 'yaml';

import {signatureState} from '../apps/desktop/scripts/sign-win.mjs';
import {codeFiles} from './win-signatures.mjs';

const yaml = path =>
  parse(readFileSync(new URL(`../${path}`, import.meta.url), 'utf8'));

/** The headers of a Windows executable, 64-bit (PE32+) or 32-bit (PE32), with a certificate table of `size` bytes. */
function executable({wide, size}) {
  const bytes = Buffer.alloc(0x200);
  bytes.write('MZ', 0, 'latin1');
  bytes.writeUInt32LE(0x80, 0x3c);
  bytes.write('PE\0\0', 0x80, 'latin1');
  bytes.writeUInt16LE(wide ? 0x20b : 0x10b, 0x98);
  bytes.writeUInt32LE(size, 0x98 + (wide ? 112 : 96) + 36);

  return bytes;
}

test('finds the Windows files that still need a signature', t => {
  const dir = mkdtempSync(join(tmpdir(), 'werk-pe-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  mkdirSync(join(dir, 'nested'));

  const files = {
    'app.exe': [executable({wide: true, size: 0}), 'unsigned'],
    'nested/pg.dll': [executable({wide: true, size: 9000}), 'signed'],
    'old.exe': [executable({wide: false, size: 0}), 'unsigned'],
    'old-signed.EXE': [executable({wide: false, size: 9000}), 'signed'],
    'linux.node': [Buffer.from('\x7fELF'), 'not-code'],
    'empty.dll': [Buffer.alloc(0), 'not-code'],
    'cut-short.dll': [Buffer.from('MZ'), 'not-code'],
  };

  for (const [name, [bytes, state]] of Object.entries(files)) {
    writeFileSync(join(dir, name), bytes);
    assert.equal(signatureState(join(dir, name)), state, name);
  }

  writeFileSync(join(dir, 'notes.txt'), executable({wide: true, size: 0}));
  assert.deepEqual(
    codeFiles(dir).sort(),
    ['app.exe', 'nested/pg.dll', 'old-signed.EXE', 'old.exe']
      .map(name => join(dir, name))
      .sort(),
  );
});

test('Boxy Windows releases stay unsigned until a Boxy signing publisher is configured', () => {
  const action = job =>
    job.steps.find(step => step.uses === './.github/actions/windows');

  const release = yaml('.github/workflows/release.yml');
  const {windows} = release.jobs;
  assert.equal(windows.environment, undefined);
  assert.equal(windows.permissions?.['id-token'], undefined);

  assert.equal(action(windows).with.sign, 'false');

  const ci = yaml('.github/workflows/ci.yml').jobs['windows-installer'];
  assert.equal(action(ci).with.sign, undefined);
  assert.equal(ci.permissions?.['id-token'], undefined);
  assert.equal(
    yaml('.github/actions/windows/action.yml').inputs.sign.default,
    'false',
  );

  // An unsigned build that names a publisher would install, then refuse every update.
  assert.equal(
    yaml('apps/desktop/electron-builder.yml').win.signtoolOptions,
    undefined,
  );

  assert.equal(
    yaml('apps/desktop/electron-builder.signed.yml').win?.signtoolOptions,
    undefined,
  );
});
