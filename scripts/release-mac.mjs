// Build, sign and verify the macOS app, then stage it and the CLI for the shared release.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {copyFileSync, existsSync, mkdirSync, readFileSync} from 'node:fs';
import {basename, dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseEnv} from 'node:util';

import {verifyPackagedFeed} from './release-assets.mjs';
import {
  finalizeMacMetadata,
  signedMacVersion,
} from './release-mac-metadata.mjs';
import {resolveVersion} from './release-version.mjs';

const stage = process.env.WERK_STAGE_DIR;

if (!stage) {
  console.error(
    'Refusing to publish a macOS-only release: WERK_STAGE_DIR is not set.\n' +
      'Desktop releases must publish macOS and Linux together via the Release workflow:\n' +
      '  See docs/releases.md for preparation and promotion.',
  );

  process.exit(1);
}

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const root = join(repoRoot, 'apps/desktop');

if (process.argv.length !== 3)
  throw new Error('Expected the planned release version.');
const pkgPath = join(root, 'package.json');
const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
const version = resolveVersion(pkg.version, process.argv[2]);
if (version !== pkg.version)
  throw new Error('The Mac build must use the planned package version.');

// Load local gitignored .env files (most specific first, without overriding explicit shell env vars)
// so release credentials like POSTHOG_CLI_API_KEY and APPLE_KEYCHAIN_PROFILE work automatically.
for (const envPath of [
  join(root, '.env.local'),
  join(root, '.env'),
  join(repoRoot, '.env.local'),
  join(repoRoot, '.env'),
]) {
  if (!existsSync(envPath)) continue;

  for (const [key, val] of Object.entries(
    parseEnv(readFileSync(envPath, 'utf8')),
  )) {
    if (process.env[key] === undefined && val !== undefined) {
      process.env[key] = val;
    }
  }
}

const hasAppleIdNotary = Boolean(
  process.env.APPLE_ID &&
  process.env.APPLE_APP_SPECIFIC_PASSWORD &&
  process.env.APPLE_TEAM_ID,
);

const profile = process.env.APPLE_KEYCHAIN_PROFILE || 'rokura-notary';
const notaryAuthArgs = hasAppleIdNotary
  ? [
      '--apple-id',
      process.env.APPLE_ID,
      '--password',
      process.env.APPLE_APP_SPECIFIC_PASSWORD,
      '--team-id',
      process.env.APPLE_TEAM_ID,
    ]
  : ['--keychain-profile', profile];

const formatArgs = args =>
  args.map((arg, i) => (args[i - 1] === '--password' ? '***' : arg)).join(' ');

const run = (cmd, args, env = {}) => {
  console.log(`\n$ ${cmd} ${formatArgs(args)}`);
  execFileSync(cmd, args, {
    cwd: root,
    stdio: 'inherit',
    env: {...process.env, ...env},
  });
};

const works = (cmd, args) => {
  try {
    execFileSync(cmd, args, {stdio: 'ignore'});

    return true;
  } catch {
    return false;
  }
};

if (!works('xcrun', ['notarytool', 'history', ...notaryAuthArgs])) {
  console.error(
    hasAppleIdNotary
      ? 'Apple notary credentials (APPLE_ID / APPLE_APP_SPECIFIC_PASSWORD / APPLE_TEAM_ID) failed verification.'
      : `No notary credentials under keychain profile "${profile}". Run once:\n` +
          `  xcrun notarytool store-credentials ${profile} --apple-id <apple-id> --team-id GRHFXT3RL9`,
  );

  process.exit(1);
}

// The CLI, at the same version (apps/cli/scripts/package.mjs reads it from this package.json): one tarball for every
// platform, as npm installs its native dependencies where it lands.
run('pnpm', ['--filter', '@n8n-werk/cli', 'package']);
const cli = join(repoRoot, 'apps/cli/out', `werk-cli-${version}.tgz`);

const dist = join(root, 'dist');
const dmg = join(dist, `Boxy-${version}-mac.dmg`);
const zip = join(dist, `Boxy-${version}-mac.zip`);
const app = join(dist, 'mac-arm64', 'Boxy.app');

// Builds, signs and notarizes the app, then signs the DMG (dmg.sign in electron-builder.yml) and writes the zip and
// latest-mac.yml that installed apps update from. Uploading is done below, once the DMG is notarized too.
run('pnpm', ['exec', 'electron-vite', 'build'], {
  N8N_WERK_RELEASE_BUILD: '1',
  N8N_LOOP_RELEASE_BUILD: '1',
});

const posthogCliKey =
  process.env.POSTHOG_CLI_API_KEY || process.env.POSTHOG_CLI_TOKEN;

if (posthogCliKey) {
  const posthogEnv = {
    POSTHOG_CLI_API_KEY: posthogCliKey,
    POSTHOG_CLI_PROJECT_ID: process.env.POSTHOG_CLI_PROJECT_ID || '393382',
  };

  const posthogHost = process.env.POSTHOG_CLI_HOST || 'https://eu.posthog.com';

  // Run sequentially: @posthog/cli lazily downloads and extracts its native
  // binary into a shared .bin_real directory on first invocation, so parallel
  // calls race on the executable and fail with EBADMACHO on macOS.
  for (const dir of [
    join(root, 'out', 'main'),
    join(root, 'out', 'renderer'),
  ]) {
    run(
      'pnpm',
      [
        'exec',
        'posthog-cli',
        '--host',
        posthogHost,
        'sourcemap',
        'inject',
        '-d',
        dir,
        '--release-name',
        'n8n-werk',
        '--release-version',
        version,
      ],
      posthogEnv,
    );

    run(
      'pnpm',
      [
        'exec',
        'posthog-cli',
        '--host',
        posthogHost,
        'sourcemap',
        'upload',
        '-d',
        dir,
        '--release-name',
        'n8n-werk',
        '--release-version',
        version,
        '--delete-after',
      ],
      posthogEnv,
    );
  }
} else {
  console.log(
    '\nSkipping PostHog source map upload (set POSTHOG_CLI_API_KEY or POSTHOG_CLI_TOKEN to enable).',
  );
}

run(
  'pnpm',
  ['exec', 'electron-builder', '--mac', '--publish', 'never'],
  hasAppleIdNotary ? {} : {APPLE_KEYCHAIN_PROFILE: profile},
);

// The DMG is a separate artifact: notarize and staple it so it passes offline Gatekeeper checks.
run('xcrun', ['notarytool', 'submit', dmg, ...notaryAuthArgs, '--wait']);

run('xcrun', ['stapler', 'staple', dmg]);

await verifyPackagedFeed(join(app, 'Contents/Resources/app-update.yml'));
assert.equal(
  signedMacVersion(app),
  version,
  'The signed app must carry the reviewed version.',
);

run('xcrun', ['stapler', 'validate', dmg]);
run('spctl', ['-a', '-vv', '-t', 'exec', app]);
run('spctl', ['-a', '-vv', '-t', 'install', dmg]);

// Copies under fixed names so /releases/latest/download/Boxy-mac.dmg (and legacy Loop-mac.dmg links) always point at the newest one.
const latestDmg = join(dist, 'Boxy-mac.dmg');
const legacyLatestDmg = join(dist, 'Loop-mac.dmg');
copyFileSync(dmg, latestDmg);
copyFileSync(dmg, legacyLatestDmg);

const legacyCli = join(repoRoot, 'apps/cli/out', `loop-cli-${version}.tgz`);
copyFileSync(cli, legacyCli);

const manifest = join(dist, 'latest-mac.yml');
const files = [
  dmg,
  latestDmg,
  legacyLatestDmg,
  zip,
  `${zip}.blockmap`,
  manifest,
  cli,
  legacyCli,
];

for (const f of files) {
  if (!existsSync(f)) {
    console.error(`Missing build output: ${f}`);
    process.exit(1);
  }
}

await finalizeMacMetadata({manifest, version, dmg, zip});

// Stage assets for the Release workflow publish job so macOS and Linux publish together.
mkdirSync(stage, {recursive: true});
for (const file of files) copyFileSync(file, join(stage, basename(file)));
console.log(`\nStaged macOS release ${version} to ${stage}.`);
