// Verify the Ubuntu 24.04+ AppArmor onboarding path against a freshly built AppImage:
// 1. Confirm kernel.apparmor_restrict_unprivileged_userns=1 is active.
// 2. Launch a copy of the AppImage with no AppArmor profile and confirm AppRun fails
//    with the documented README link.
// 3. Apply the exact per-app AppArmor profile snippet from README.md (using sudo tee
//    and sudo apparmor_parser -r on the disposable CI runner).
// 4. Relaunch that AppImage under xvfb with the Chromium sandbox enabled (no --no-sandbox).
import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

export const APPARMOR_DOCS_URL =
  'https://github.com/bernajaber/boxy#ubuntu-2404-and-later';

const README_TARGET_LINE = 'APP=$(readlink -f "$HOME/.local/bin/boxy")';
const USERNS_SYSCTL_PATH =
  '/proc/sys/kernel/apparmor_restrict_unprivileged_userns';

export function extractReadmeAppArmorSnippet(readmeText) {
  const headingMatch = /^### Ubuntu 24\.04 and later\s*$/m.exec(readmeText);
  assert.ok(
    headingMatch,
    'README.md is missing the "### Ubuntu 24.04 and later" section',
  );

  const afterHeading = readmeText.slice(
    headingMatch.index + headingMatch[0].length,
  );

  const nextHeading = /^##+ /m.exec(afterHeading);
  const section = nextHeading
    ? afterHeading.slice(0, nextHeading.index)
    : afterHeading;

  const fenceMatch = /```sh\n([\s\S]*?)\n```/.exec(section);
  assert.ok(
    fenceMatch,
    'README.md "### Ubuntu 24.04 and later" section is missing its ```sh snippet',
  );

  const snippet = fenceMatch[1];
  assert.ok(
    snippet.includes(README_TARGET_LINE),
    `README.md AppArmor snippet must contain: ${README_TARGET_LINE}`,
  );

  assert.match(
    snippet,
    /sudo tee "\/etc\/apparmor\.d\/\$NAME"/,
    'README.md AppArmor snippet must write the profile via sudo tee',
  );

  assert.match(
    snippet,
    /sudo apparmor_parser -r "\/etc\/apparmor\.d\/\$NAME"/,
    'README.md AppArmor snippet must load the profile via sudo apparmor_parser -r',
  );

  return snippet;
}

export function buildReadmeSnippetForTarget(snippet) {
  assert.ok(
    snippet.includes(README_TARGET_LINE),
    `AppArmor snippet is missing expected target assignment: ${README_TARGET_LINE}`,
  );

  return snippet.replace(
    README_TARGET_LINE,
    'APP=$(readlink -f "$TARGET_APPIMAGE")',
  );
}

export function assertPreProfileFailure({
  status,
  stdout,
  stderr,
  appImagePath,
}) {
  assert.equal(
    status,
    1,
    `Expected pre-profile AppImage launch to exit 1, got ${status}.\nstdout:\n${stdout}\nstderr:\n${stderr}`,
  );

  assert.equal(
    stdout.trim(),
    '',
    `Expected empty stdout when AppRun blocks launch, got:\n${stdout}`,
  );

  assert.match(
    stderr,
    /unprivileged user namespaces/,
    `Expected pre-profile stderr to mention unprivileged user namespaces, got:\n${stderr}`,
  );

  assert.ok(
    stderr.includes(APPARMOR_DOCS_URL),
    `Expected pre-profile stderr to link to ${APPARMOR_DOCS_URL}, got:\n${stderr}`,
  );

  assert.ok(
    stderr.includes(appImagePath),
    `Expected pre-profile stderr to reference ${appImagePath}, got:\n${stderr}`,
  );
}

export function assertProfileFile({profileName, resolvedAppPath, content}) {
  assert.match(content, /^abi <abi\/4\.0>,$/m);
  assert.match(content, /^include <tunables\/global>$/m);
  assert.ok(
    content.includes(
      `profile ${profileName} "${resolvedAppPath}" flags=(unconfined) {`,
    ),
    `Profile ${profileName} does not match expected target path ${resolvedAppPath}:\n${content}`,
  );

  assert.match(content, /^\s*userns,$/m);
  assert.ok(
    content.includes(`include if exists <local/${profileName}>`),
    `Profile ${profileName} is missing local include:\n${content}`,
  );
}

function computeCksumProfileName(resolvedAppPath) {
  const output = execFileSync('cksum', [], {
    input: resolvedAppPath,
    encoding: 'utf8',
  });

  const [checksum] = output.trim().split(/\s+/);
  assert.match(checksum, /^\d+$/, `Unexpected cksum output: ${output}`);

  return `boxy-${checksum}`;
}

function assertUsernsRestricted() {
  const value = readFileSync(USERNS_SYSCTL_PATH, 'utf8').trim();
  assert.equal(
    value,
    '1',
    `Expected ${USERNS_SYSCTL_PATH} to be 1, got "${value}"`,
  );
}

function runVerification(sourceImageArg) {
  assert.equal(
    process.platform,
    'linux',
    'verify-apparmor-appimage.mjs must run on Linux',
  );

  assert.ok(
    sourceImageArg,
    'Usage: node scripts/verify-apparmor-appimage.mjs <path-to-AppImage>',
  );

  const repoRoot = fileURLToPath(new URL('..', import.meta.url));
  const readmePath = join(repoRoot, 'README.md');
  const smokeScript = join(repoRoot, 'scripts', 'smoke-appimage.mjs');
  const sourceImage = resolve(sourceImageArg);

  assertUsernsRestricted();
  console.log('Confirmed kernel.apparmor_restrict_unprivileged_userns=1');

  const workDir = mkdtempSync(join(tmpdir(), 'boxy-apparmor-readme-'));
  const targetImage = join(workDir, 'Boxy-linux-x86_64.AppImage');

  try {
    copyFileSync(sourceImage, targetImage);
    chmodSync(targetImage, 0o755);
    const resolvedTarget = realpathSync(targetImage);

    // Launch without an AppArmor profile and without DISPLAY/WAYLAND_DISPLAY so
    // AppRun reports its error directly on stderr without invoking zenity/kdialog.
    const preProfileEnv = {...process.env};
    delete preProfileEnv.DISPLAY;
    delete preProfileEnv.WAYLAND_DISPLAY;

    const preProfile = spawnSync(resolvedTarget, [], {
      cwd: workDir,
      encoding: 'utf8',
      timeout: 30_000,
      env: preProfileEnv,
    });

    assert.equal(
      preProfile.error,
      undefined,
      `Failed to execute pre-profile AppImage: ${preProfile.error?.message}`,
    );

    assertPreProfileFailure({
      status: preProfile.status,
      stdout: preProfile.stdout ?? '',
      stderr: preProfile.stderr ?? '',
      appImagePath: resolvedTarget,
    });

    console.log(
      'Verified pre-profile AppRun failure:',
      (preProfile.stderr ?? '').trim(),
    );

    // Extract and run the exact documented README.md AppArmor profile snippet.
    const readmeText = readFileSync(readmePath, 'utf8');
    const readmeSnippet = extractReadmeAppArmorSnippet(readmeText);
    const runnableSnippet = buildReadmeSnippetForTarget(readmeSnippet);

    const applyResult = spawnSync('/bin/sh', ['-eu', '-c', runnableSnippet], {
      cwd: workDir,
      encoding: 'utf8',
      env: {
        ...process.env,
        TARGET_APPIMAGE: resolvedTarget,
      },
    });

    assert.equal(
      applyResult.error,
      undefined,
      `Failed to run README AppArmor snippet: ${applyResult.error?.message}`,
    );

    assert.equal(
      applyResult.status,
      0,
      `README AppArmor snippet exited ${applyResult.status}.\nstdout:\n${applyResult.stdout}\nstderr:\n${applyResult.stderr}`,
    );

    const profileName = computeCksumProfileName(resolvedTarget);
    const profilePath = `/etc/apparmor.d/${profileName}`;
    const profileContent = readFileSync(profilePath, 'utf8');
    assertProfileFile({
      profileName,
      resolvedAppPath: resolvedTarget,
      content: profileContent,
    });

    assertUsernsRestricted();
    console.log(`Applied documented README AppArmor profile at ${profilePath}`);

    // Relaunch the profiled AppImage under Xvfb with Chromium sandbox enabled.
    const relaunch = spawnSync(
      'xvfb-run',
      ['-a', process.execPath, smokeScript, resolvedTarget],
      {
        cwd: repoRoot,
        stdio: 'inherit',
        timeout: 180_000,
      },
    );

    assert.equal(
      relaunch.error,
      undefined,
      `Failed to relaunch AppImage via xvfb-run: ${relaunch.error?.message}`,
    );

    assert.equal(
      relaunch.status,
      0,
      `Profiled AppImage smoke launch failed with exit code ${relaunch.status}`,
    );

    assertUsernsRestricted();
    console.log(
      'Verified profiled AppImage relaunched with Chromium sandbox enabled',
    );
  } finally {
    rmSync(workDir, {recursive: true, force: true});
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  runVerification(process.argv[2]);
}
