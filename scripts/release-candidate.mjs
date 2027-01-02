// Select a desktop build without committing a version bump to main. The
// explicit prepared path still supports curated notes and combined releases.
import assert from 'node:assert/strict';
import {existsSync, readFileSync} from 'node:fs';
import {join} from 'node:path';

import {
  checkNotes,
  cliUpgrade,
  git,
  manifest,
  packageAt,
  releaseAt,
} from './prepare-release.mjs';
import {ciWorkflow, legacyRepository, repository} from './release-github.mjs';
import {generateReleaseNotes} from './release-notes.mjs';
import {
  assertAvailable,
  compareVersions,
  proposedVersion,
  versionOf,
} from './release-version.mjs';

// Keep bundled Markdown (skills, prompts) eligible. Ignore the website,
// server, root docs, CI, and files that only exercise the shipped code.
const desktopPaths = [
  'apps/desktop/',
  'apps/cli/',
  'packages/',
  'patches/',
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'THIRD_PARTY_NOTICES.txt',
  ':(exclude,glob)**/test/**',
  ':(exclude,glob)**/tests/**',
  ':(exclude,glob)**/*.test.*',
  ':(exclude,glob)**/README.md',
  ':(exclude)apps/desktop/CHANGELOG.md',
  ':(exclude)apps/desktop/release.json',
];

const combinedPaths = ['apps/server/', ...desktopPaths];

function hasChanges(cwd, from, to, combined = false) {
  const paths = combined ? combinedPaths : desktopPaths;

  return Boolean(git(cwd, 'diff', '--name-only', from, to, '--', ...paths));
}

// The scheduler can fire while another main push is being tested. Follow
// main's first parents, ignoring successful runs from unrelated histories.
async function latestGreen(api, cwd, from, head) {
  const commits = git(cwd, 'rev-list', '--first-parent', `${from}..${head}`)
    .trim()
    .split('\n');

  const filter = `/actions/workflows/${ciWorkflow}.yml/runs?branch=main&event=push&status=success&per_page=100`;

  for (let page = 1; page <= 10; page++) {
    const {workflow_runs: runs} = await api.get(`${filter}&page=${page}`);
    const green = new Set(runs.map(run => run.head_sha));
    const source = commits.find(sha => green.has(sha));
    if (source) return source;
    // GitHub returns pushes newest first. No need to scan past the last release.
    if (runs.length < 100 || runs.some(run => run.head_sha === from)) break;
  }

  throw new Error('No successful main CI push since the previous release.');
}

function previousSource(cwd, head, {native, previous}) {
  const tag = previous.tag;
  const from = git(
    cwd,
    'rev-parse',
    '--verify',
    `refs/tags/${tag}^{commit}`,
  ).trim();

  const last = native.releases.find(
    r => r.tag_name === tag && !r.draft && !r.prerelease,
  );

  if (
    tag === 'v0.1.95' &&
    last.id === 491156334 &&
    last.immutable &&
    last.target_commitish === 'main'
  ) {
    assert.equal(
      native.tags.find(t => t.name === tag)?.commit.sha,
      from,
      'The bridge tag does not match GitHub.',
    );

    // This immutable bridge predates the public docs rewrite. Match its
    // exact subject on main, then verify everything except the docs and README.
    const subject = git(cwd, 'show', '-s', '--format=%s', from).trim();
    const matches = git(
      cwd,
      'log',
      '--first-parent',
      '--format=%H %s',
      '--fixed-strings',
      `--grep=${subject}`,
      head,
    )
      .split('\n')
      .filter(line => line.slice(41) === subject);

    assert.equal(matches.length, 1, 'Missing or ambiguous bridge commit.');
    const base = matches[0].slice(0, 40);
    assert.equal(
      git(
        cwd,
        'diff',
        '--name-only',
        from,
        base,
        '--',
        '.',
        ':(exclude)docs/',
        ':(exclude)README.md',
      ),
      '',
      'The bridge source differs from the published version.',
    );

    return base;
  }

  assert.equal(
    last.target_commitish,
    from,
    'The previous release tag has moved.',
  );

  return from;
}

function automaticNotes(
  cwd,
  source,
  previous,
  version,
  base,
  combined = false,
) {
  if (previous.repository === legacyRepository)
    return [
      `Boxy ${version} for Apple Silicon Macs, x86_64 Linux and Windows, with the Boxy CLI.`,
      'Future desktop updates and release notes come from [Boxy](https://github.com/bernajaber/boxy/releases).',
      cliUpgrade(version),
    ].join('\n\n');

  const paths = combined ? combinedPaths : desktopPaths;
  const log = git(
    cwd,
    'log',
    '--first-parent',
    '--format=%H %s',
    '-n',
    '50',
    `${base}..${source}`,
    '--',
    ...paths,
  ).trim();

  // Treat commit subjects as text. Do not forward command markup, images
  // or mentions to GitHub Releases or the Settings renderer.
  const changes = log
    .split('\n')
    .filter(Boolean)
    .map(line => {
      const sha = line.slice(0, 40);
      const subject = line
        .slice(41, 301)
        .replace(/\p{Cc}/gu, ' ')
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;')
        .replaceAll('@', '&#64;')
        .replace(/([\\`*_[\]~])/g, '\\$1');

      return `- ${subject} ([${sha.slice(0, 7)}](https://github.com/${repository}/commit/${sha}))`;
    });

  return changes.length
    ? `### What's new\n\n${changes.join('\n')}`
    : `Boxy ${version}.`;
}

async function generatedRelease(
  api,
  cwd,
  source,
  previous,
  base,
  combined = false,
  env = {},
) {
  const {version: current} = packageAt(cwd, source);
  const version = proposedVersion(current, 'patch', previous);
  const fallback = automaticNotes(
    cwd,
    source,
    previous,
    version,
    base,
    combined,
  );

  const notes =
    previous.repository === legacyRepository || !base
      ? fallback
      : await generateReleaseNotes({
          cwd,
          source,
          previous,
          version,
          base,
          paths: combined ? combinedPaths : desktopPaths,
          api,
          env,
          fallback,
        });

  checkNotes(notes);

  return {version, previous, target: combined ? 'all' : 'desktop', notes};
}

export async function selectCandidate(
  api,
  cwd,
  head,
  mode,
  state,
  combined = false,
  env = {},
) {
  const {previous} = state;
  const nightly = mode === 'nightly';

  if (mode === 'prepared') {
    const source = git(
      cwd,
      'log',
      '-1',
      '--first-parent',
      '--format=%H',
      head,
      '--',
      manifest,
    ).trim();

    assert(source, 'Prepare a reviewed release before choosing prepared.');
    const release = releaseAt(cwd, source);
    assert.deepEqual(
      release.previous,
      previous,
      'The published version changed.',
    );

    assertAvailable(release.version, state);

    return {source, release};
  }

  assert(nightly || mode === 'release');
  if (nightly && previous.repository !== repository)
    return {
      skip: 'Publish the first native release on demand before enabling nightlies.',
    };

  const file = join(cwd, manifest);

  if (existsSync(file)) {
    const pending = JSON.parse(readFileSync(file, 'utf8'));

    if (compareVersions(pending.version, versionOf(previous.tag)) > 0) {
      const message = `Reviewed v${pending.version} is pending. Use prepared or recover the original build.`;
      if (nightly) return {skip: message};
      throw new Error(message);
    }
  }

  let source = head;
  let from;

  if (previous.repository === repository) {
    from = previousSource(cwd, head, state);
    git(cwd, 'merge-base', '--is-ancestor', from, head);
    if (from === head) return {skip: 'This commit is already released.'};

    if (nightly) {
      const skip = combined
        ? 'No new product changes with passing CI.'
        : 'No new desktop or CLI changes with passing CI.';

      if (!hasChanges(cwd, from, head, combined)) return {skip};
      source = await latestGreen(api, cwd, from, head);
      if (!hasChanges(cwd, from, source, combined)) return {skip};
    }
  }

  const release = await generatedRelease(
    api,
    cwd,
    source,
    previous,
    from,
    combined,
    env,
  );

  assertAvailable(release.version, state);

  return {source, release};
}
