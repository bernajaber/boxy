import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';

import {
  APPARMOR_DOCS_URL,
  assertPreProfileFailure,
  assertProfileFile,
  buildReadmeSnippetForTarget,
  extractReadmeAppArmorSnippet,
} from './verify-apparmor-appimage.mjs';

const readmePath = fileURLToPath(new URL('../README.md', import.meta.url));
const appRunPath = fileURLToPath(
  new URL('../apps/desktop/scripts/AppRun', import.meta.url),
);

test('extracts the Ubuntu 24.04 AppArmor snippet from README.md and retargets APP', () => {
  const readme = readFileSync(readmePath, 'utf8');
  const snippet = extractReadmeAppArmorSnippet(readme);
  const adapted = buildReadmeSnippetForTarget(snippet);

  assert.match(adapted, /APP=\$\(readlink -f "\$TARGET_APPIMAGE"\)/);
  assert.doesNotMatch(
    adapted,
    /APP=\$\(readlink -f "\$HOME\/\.local\/bin\/boxy"\)/,
  );

  assert.match(adapted, /sudo tee "\/etc\/apparmor\.d\/\$NAME"/);
  assert.match(adapted, /sudo apparmor_parser -r "\/etc\/apparmor\.d\/\$NAME"/);
});

test('rejects README text missing the Ubuntu 24.04 AppArmor section or snippet', () => {
  assert.throws(
    () => extractReadmeAppArmorSnippet('# Boxy\n\nNo section here.\n'),
    /missing the "### Ubuntu 24\.04 and later" section/,
  );

  assert.throws(
    () =>
      extractReadmeAppArmorSnippet(
        '### Ubuntu 24.04 and later\n\nNo shell block.\n',
      ),
    /missing its ```sh snippet/,
  );
});

test('validates pre-profile AppRun failure output and rejects wrong links or exit codes', () => {
  const appImagePath =
    '/tmp/boxy-apparmor-readme-1234/Boxy-linux-x86_64.AppImage';

  const expectedStderr = `Boxy: The Chromium sandbox requires unprivileged user namespaces, which AppArmor restricts for ${appImagePath}. To allow them for Boxy only, see ${APPARMOR_DOCS_URL}\n`;

  assertPreProfileFailure({
    status: 1,
    stdout: '',
    stderr: expectedStderr,
    appImagePath,
  });

  assert.throws(
    () =>
      assertPreProfileFailure({
        status: 0,
        stdout: '',
        stderr: expectedStderr,
        appImagePath,
      }),
    /Expected pre-profile AppImage launch to exit 1/,
  );

  assert.throws(
    () =>
      assertPreProfileFailure({
        status: 1,
        stdout: '',
        stderr: `Boxy: The Chromium sandbox requires unprivileged user namespaces for ${appImagePath}. See https://github.com/n8n-io/werk#ubuntu-2404-and-later\n`,
        appImagePath,
      }),
    /Expected pre-profile stderr to link to/,
  );

  assert.throws(
    () =>
      assertPreProfileFailure({
        status: 1,
        stdout: 'unexpected output',
        stderr: expectedStderr,
        appImagePath,
      }),
    /Expected empty stdout/,
  );
});

test('validates generated per-app AppArmor profile contents', () => {
  const profileName = 'boxy-123456789';
  const resolvedAppPath =
    '/tmp/boxy-apparmor-readme-1234/Boxy-linux-x86_64.AppImage';

  const validProfile = [
    'abi <abi/4.0>,',
    'include <tunables/global>',
    '',
    `profile ${profileName} "${resolvedAppPath}" flags=(unconfined) {`,
    '  userns,',
    `  include if exists <local/${profileName}>`,
    '}',
    '',
  ].join('\n');

  assertProfileFile({
    profileName,
    resolvedAppPath,
    content: validProfile,
  });

  assert.throws(
    () =>
      assertProfileFile({
        profileName,
        resolvedAppPath,
        content: validProfile.replace('  userns,\n', ''),
      }),
    /userns/,
  );
});

test('AppRun keeps the Boxy Ubuntu 24.04 AppArmor docs link and never disables the sandbox', () => {
  const appRun = readFileSync(appRunPath, 'utf8');
  assert.ok(appRun.includes(APPARMOR_DOCS_URL));
  assert.doesNotMatch(appRun, /--no-sandbox/);
});
