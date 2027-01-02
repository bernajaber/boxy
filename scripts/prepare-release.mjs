// Optional reviewed releases and CI use the same three-file contract.
// Regular nightly and on-demand releases take their version from the run.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {readFileSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';

import {legacyRepository, repository} from './release-github.mjs';
import {compareVersions, nextVersion, versionOf} from './release-version.mjs';

const pkg = 'apps/desktop/package.json';
export const manifest = 'apps/desktop/release.json';
const changelog = 'apps/desktop/CHANGELOG.md';
const files = [pkg, manifest, changelog];

export const git = (cwd, ...args) =>
  execFileSync('git', args, {cwd, encoding: 'utf8'});
const json = value => JSON.stringify(value, null, 2) + '\n';
const at = (cwd, ref, file) => git(cwd, 'show', `${ref}:${file}`);
export const packageAt = (cwd, ref) => JSON.parse(at(cwd, ref, pkg));

function olderNotes(cwd, ref) {
  return git(cwd, 'ls-tree', '--name-only', ref, '--', changelog)
    ? '\n' + at(cwd, ref, changelog)
    : '';
}

export function checkNotes(notes) {
  assert(
    notes.trim() && Buffer.byteLength(notes) < 100_000,
    'Provide nonempty public release notes.',
  );

  assert(!notes.includes('<!-- werk-release'), 'Reserved release receipt.');
  assert(
    !/^## /m.test(notes),
    'Use headings below level two inside release notes.',
  );
}

export function cliUpgrade(version) {
  return [
    '### CLI upgrade',
    'If you installed `@n8n-loop/cli` globally, remove it before installing the new tarball. Run the new CLI with `boxy`.',
    '```sh\nnpm uninstall -g @n8n-loop/cli\nnpm install -g ./werk-cli-' +
      version +
      '.tgz\n```',
  ].join('\n\n');
}

export function prepare(cwd, {state, bump, target, notes, dryRun}) {
  const base = git(cwd, 'rev-parse', 'HEAD').trim();
  const before = packageAt(cwd, base);
  const version = nextVersion(before.version, bump, state);
  const plan = {version, previous: state.previous, base, target};
  let highlights = notes.replaceAll('\r\n', '\n').trim();
  checkNotes(highlights);
  if (
    state.previous.repository === legacyRepository &&
    !highlights.includes('@n8n-loop/cli')
  )
    highlights += '\n\n' + cliUpgrade(version);

  const entry = `## v${version}\n\n${highlights}\n`;
  const next = {
    [pkg]: json({...before, version}),
    [manifest]: json(plan),
    [changelog]: entry + olderNotes(cwd, base),
  };

  if (!dryRun) {
    assert.equal(
      git(cwd, 'rev-parse', 'origin/main').trim(),
      base,
      'Prepare on a branch based on current origin/main.',
    );

    assert(
      !git(cwd, 'status', '--porcelain', '--', ...files),
      'Commit or restore changes to release files before preparing.',
    );

    for (const [file, contents] of Object.entries(next))
      writeFileSync(join(cwd, file), contents);
  }

  return `${pkg}: ${before.version} -> ${version}\n${manifest}\n${next[manifest]}\n${changelog}\n${entry}`;
}

export function readRelease(cwd, sha, base) {
  assert(
    /^[a-f0-9]{40}$/.test(sha) && /^[a-f0-9]{40}$/.test(base),
    'Invalid release commit.',
  );

  const changed = git(
    cwd,
    'diff',
    '--no-renames',
    '--name-only',
    '-z',
    base,
    sha,
  )
    .split('\0')
    .filter(Boolean);

  const before = packageAt(cwd, base);
  const after = packageAt(cwd, sha);

  if (
    !changed.includes(manifest) &&
    !changed.includes(changelog) &&
    before.version === after.version
  )
    return null;

  assert.deepEqual(
    changed.sort(),
    [...files].sort(),
    'Only the three release files may change. Refresh the release branch.',
  );

  const plan = JSON.parse(at(cwd, sha, manifest));
  const {version, target, previous} = plan;
  assert.deepEqual(
    plan,
    {version, previous, base, target},
    'Stale or unexpected release metadata. Prepare again from main.',
  );

  assert(
    ['desktop', 'all'].includes(target),
    'Invalid desktop release target.',
  );

  assert(
    [repository, legacyRepository].includes(previous?.repository) &&
      versionOf(previous.tag),
    'Invalid previous release.',
  );

  assert(
    compareVersions(version, before.version) > 0 &&
      compareVersions(version, versionOf(previous.tag)) > 0,
    'Release version must increase.',
  );

  assert.deepEqual(
    after,
    {...before, version},
    'Only the desktop package version may change.',
  );

  const text = at(cwd, sha, changelog);
  const prefix = `## v${version}\n\n`;
  const suffix = '\n' + olderNotes(cwd, base);
  assert(
    text.startsWith(prefix) && text.endsWith(suffix),
    'Add one changelog entry for the new version.',
  );

  const notes = text.slice(prefix.length, -suffix.length);
  checkNotes(notes);

  return {...plan, notes};
}

export function releaseAt(cwd, sha) {
  assert(/^[a-f0-9]{40}$/.test(sha));
  const base = git(cwd, 'rev-parse', `${sha}^1`).trim();
  const result = readRelease(cwd, sha, base);
  assert(result, 'The selected commit did not prepare a release.');
  assert.equal(
    at(cwd, sha, manifest),
    readFileSync(join(cwd, manifest), 'utf8'),
    'A newer proposal superseded this run.',
  );

  return result;
}

// A synthetic merge can hide a split proposal. Validate the source history
// too, since prepared will read the commit that last changed the manifest.
export function checkReleaseRange(cwd, sha, base, head = sha) {
  const combined = readRelease(cwd, sha, base);
  if (!combined) return;
  assert.match(head, /^[a-f0-9]{40}$/);
  const commit = git(
    cwd,
    'rev-list',
    '--first-parent',
    `${base}..${head}`,
    '--',
    manifest,
  ).trim();

  const message =
    'Prepare the version, manifest and release notes together in one commit.';

  assert.match(commit, /^[a-f0-9]{40}$/, message);
  assert.deepEqual(releaseAt(cwd, commit), combined, message);
}

// The renderer, Electron Builder and the CLI packer all read this file.
// Only change it in the ephemeral Mac and Linux checkouts.
export function setBuildVersion(cwd, env) {
  assert.equal(env.GITHUB_ACTIONS, 'true');
  assert.equal(env.GITHUB_REPOSITORY, repository);
  assert.equal(env.GITHUB_REF, 'refs/heads/main');
  assert.equal(env.GITHUB_RUN_ATTEMPT, '1');
  assert.equal(git(cwd, 'rev-parse', 'HEAD').trim(), env.SOURCE);
  const before = packageAt(cwd, env.SOURCE);
  assert(
    compareVersions(env.VERSION, before.version) >= 0,
    'Build version would go backwards.',
  );

  const file = join(cwd, pkg);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), before);
  if (env.VERSION !== before.version)
    writeFileSync(file, json({...before, version: env.VERSION}));
}

if (import.meta.main) {
  const cwd = process.cwd();
  if (process.argv[2] === '--set-build-version')
    setBuildVersion(cwd, process.env);
  else
    checkReleaseRange(
      cwd,
      git(cwd, 'rev-parse', 'HEAD').trim(),
      process.env.BASE_SHA,
      process.env.PROPOSAL_HEAD || undefined,
    );
}
