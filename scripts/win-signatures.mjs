// Checks Windows signatures the way Windows does. Unsigned builds still check the signatures that third-party files carry.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

import {signatureState} from '../apps/desktop/scripts/sign-win.mjs';

const PUBLISHER = /^CN=n8n GmbH, O=n8n GmbH,/;

const READ_SIGNATURES = `
$ErrorActionPreference = 'Stop'
$files = Get-Content -LiteralPath $env:WERK_FILES -Raw -Encoding UTF8 | ConvertFrom-Json
$found = foreach ($file in $files) {
  $signature = Get-AuthenticodeSignature -LiteralPath $file
  [pscustomobject]@{
    path = $file
    status = "$($signature.Status)"
    subject = "$($signature.SignerCertificate.Subject)"
    timestamped = [bool]$signature.TimeStamperCertificate
  }
}
ConvertTo-Json -InputObject @($found) -Compress
`;

export function codeFiles(dir) {
  return readdirSync(dir, {recursive: true, withFileTypes: true})
    .filter(entry => entry.isFile() && /\.(exe|dll|node)$/i.test(entry.name))
    .map(entry => join(entry.parentPath, entry.name))
    .filter(path => signatureState(path) !== 'not-code');
}

function readSignatures(files) {
  const dir = mkdtempSync(join(tmpdir(), 'werk-signatures-'));

  try {
    const list = join(dir, 'files.json');
    writeFileSync(list, JSON.stringify(files));
    // Windows PowerShell can't load its own security module through PowerShell 7's module path.
    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        ([name]) => name.toLowerCase() !== 'psmodulepath',
      ),
    );

    return JSON.parse(
      execFileSync(
        join(
          process.env.SystemRoot,
          'System32/WindowsPowerShell/v1.0/powershell.exe',
        ),
        ['-NoProfile', '-NonInteractive', '-Command', READ_SIGNATURES],
        {
          encoding: 'utf8',
          env: {...env, WERK_FILES: list},
          maxBuffer: 16 * 1024 * 1024,
          windowsHide: true,
        },
      ),
    );
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
}

/** Fails unless Windows accepts every signature, and `ours` carry n8n's. Our certificates last days, so they need a timestamp. */
export function checkSignatures(files, {signed, ours}) {
  const checked = signed
    ? files
    : files.filter(path => signatureState(path) === 'signed');

  assert(checked.length, 'Expected Windows files with signatures.');
  const signatures = readSignatures(checked);
  assert.equal(signatures.length, checked.length);
  let mine = 0;

  for (const {path, status, subject, timestamped} of signatures) {
    assert.equal(status, 'Valid', `${path} is not signed correctly`);
    const n8n = PUBLISHER.test(subject);
    if (n8n) mine += 1;
    if (n8n) assert(timestamped, `${path} has no timestamp`);
    else if (signed)
      assert(!ours.includes(path), `${path} is signed by ${subject}`);
  }

  console.log(
    `Verified ${checked.length} of ${files.length} Windows files as signed, ${mine} by n8n GmbH`,
  );
}
