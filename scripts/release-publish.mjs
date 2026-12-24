// The publisher has contents:write. Use only Node builtins and reviewed code
// from main here. Downloaded artifacts are data, never commands or modules.
import assert from 'node:assert/strict';
import {appendFileSync, readFileSync} from 'node:fs';
import {join} from 'node:path';

import {
  filenames,
  hashStream,
  mapLimit,
  releaseContext,
  sha256,
  stagedHashes,
} from './release-assets.mjs';
import {github, repository} from './release-github.mjs';
import {readPlan, requireCurrentRelease} from './release-plan.mjs';
import {assertAvailable, history} from './release-version.mjs';

// A matching tag alone cannot authorize resuming a draft. Bind it to the
// original run, approved notes and exact payloads, including both aliases.
function receipt(evidence) {
  const {hashes, ...context} = evidence;
  const entries = Object.keys(hashes)
    .sort()
    .map(name => {
      const {size, digest, sha512} = hashes[name];

      return [name, size, digest, sha512];
    });

  return {...context, filesHash: sha256(JSON.stringify(entries))};
}

function body(notes, proof) {
  return `${notes}\n\n<!-- werk-release ${JSON.stringify(proof)} -->`;
}

function checkCloud(cloud, source) {
  assert(
    cloud?.revision?.endsWith(`-gh-${source}`) &&
      /^sha256:[0-9a-f]{64}$/.test(cloud.digest),
    'Cloud rollout is missing or belongs to another commit.',
  );
}

export function publishedReceipt(release, hashes) {
  const text = release.body?.replaceAll('\r\n', '\n');
  const match = text?.match(/\n\n<!-- werk-release (.+) -->$/);
  assert(match, 'Missing Werk release receipt.');
  const {id, cloud, ...proof} = JSON.parse(match[1]);
  const notes = text.slice(0, match.index);
  assert.equal(id, release.id);
  assert.equal(proof.repository, repository);
  assert.equal(proof.source, release.target_commitish);
  assert.equal(proof.notesHash, sha256(notes));
  assert.equal(release.tag_name, `v${proof.version}`);
  assert.equal(
    proof.filesHash,
    receipt({hashes}).filesHash,
    'The downloads differ from the approved build.',
  );

  if (proof.target === 'all') checkCloud(cloud, proof.source);

  return proof;
}

function checkRelease(release, evidence, notes) {
  assert.equal(release.tag_name, `v${evidence.version}`);
  assert.equal(release.prerelease, false);
  assert.equal(
    release.target_commitish,
    evidence.source,
    'Draft targets a different commit.',
  );

  assert.equal(release.name, `Boxy ${evidence.version}`);
  const proof = receipt(evidence);

  if (release.draft) {
    assert.equal(
      release.body?.replaceAll('\r\n', '\n'),
      body(notes, proof),
      'The draft does not match this build.',
    );
  } else {
    assert.deepEqual(publishedReceipt(release, evidence.hashes), proof);
  }
}

export function checkAssets(assets, hashes, operation) {
  const missing = new Set(Object.keys(hashes));
  const starters = [];

  for (const asset of assets) {
    const {name} = asset;
    assert(
      missing.delete(name),
      `Unexpected or duplicate release asset: ${name}`,
    );

    // GitHub can leave a zero-byte placeholder on a 502. Validate every
    // entry (including duplicate names) before deleting anything.
    if (operation === 'recover' && asset.state === 'starter') {
      assert.equal(asset.size, 0, `Nonempty starter: ${name}`);
      assert(
        Number.isSafeInteger(asset.id) && asset.id > 0,
        'Invalid starter asset ID.',
      );

      starters.push(asset);
      continue;
    }

    assert.equal(asset.state, 'uploaded', `Incomplete upload: ${name}`);
    assert.equal(asset.size, hashes[name].size, `Wrong size: ${name}`);
    assert.equal(asset.digest, hashes[name].digest, `Wrong digest: ${name}`);
  }

  if (operation !== 'build' && operation !== 'recover')
    assert(!missing.size, `Missing release assets: ${[...missing].join(', ')}`);

  return {missing, starters};
}

async function verifyTag(api, tag, source) {
  const ref = await api.get(`/git/ref/tags/${tag}`);
  assert.equal(ref.object.type, 'commit');
  assert.equal(ref.object.sha, source, 'Release tag has moved.');
}

export async function publish({
  api,
  legacy,
  plan,
  evidence,
  operation,
  dir,
  approvedId,
  cloud,
}) {
  const {version, notes} = plan;
  const tag = `v${version}`;
  const stage = operation === 'build' || operation === 'recover';
  const promote = operation === 'promote';
  assert(stage || promote || operation === 'publish');
  assert.deepEqual(
    Object.keys(evidence.hashes).sort(),
    Object.values(filenames(version)).sort(),
  );

  if (stage) {
    assert.deepEqual(
      await stagedHashes(dir, version),
      evidence.hashes,
      'Staged files changed.',
    );
  }

  const state = await history(api, legacy);
  const existing = state.native.releases.filter(r => r.tag_name === tag);
  assert(existing.length <= 1, `Multiple releases for ${tag}.`);
  let [release] = existing;
  const ref = state.native.tags.find(t => t.name === tag);
  assertAvailable(version, state, release?.id);
  if (!release || release.draft)
    assert.deepEqual(
      plan.previous,
      state.previous,
      'The previous release changed.',
    );

  if (!release) {
    assert(
      stage,
      'A verified draft is required. Recover the original run first.',
    );

    release = await api.post('/releases', {
      tag_name: tag,
      target_commitish: evidence.source,
      name: `Boxy ${version}`,
      body: body(notes, receipt(evidence)),
      draft: true,
      prerelease: false,
    });
  }

  checkRelease(release, evidence, notes);
  const id = release.id;
  assert(Number.isSafeInteger(id));
  if (promote)
    assert.equal(String(id), approvedId, 'Draft changed after approval.');
  if (ref) await verifyTag(api, tag, evidence.source);

  const {missing, starters} = checkAssets(
    release.assets,
    evidence.hashes,
    release.draft ? operation : undefined,
  );

  await mapLimit(starters, 4, async asset => {
    await api.deleteAsset(asset.id);
    missing.add(asset.name);
  });

  await mapLimit(missing, 4, name => api.upload(id, name, join(dir, name)));

  if (missing.size) {
    release = await api.get(`/releases/${id}`);
    assert.equal(release.id, id);
    assert(release.draft);
    checkRelease(release, evidence, notes);
    checkAssets(release.assets, evidence.hashes);
  }

  // Download every byte after staging and again before the cloud rollout.
  // After approval, recheck the server digests and identity before publishing.
  if (!promote) {
    await mapLimit(release.assets, 4, async asset => {
      const bytes = await api.download(asset.id);
      assert.deepEqual(
        await hashStream(bytes),
        evidence.hashes[asset.name],
        `Download mismatch: ${asset.name}`,
      );
    });
  }

  if (promote && release.draft) {
    if (plan.target === 'all') checkCloud(cloud, evidence.source);

    if (!ref)
      await api.post('/git/refs', {
        ref: `refs/tags/${tag}`,
        sha: evidence.source,
      });
    await verifyTag(api, tag, evidence.source);
    release = await api.patch(`/releases/${id}`, {
      draft: false,
      prerelease: false,
      make_latest: 'true',
      body: body(notes, {...receipt(evidence), id, cloud}),
    });

    assert.equal(release.id, id);
    assert.equal(release.draft, false);
    checkRelease(release, evidence, notes);
    checkAssets(release.assets, evidence.hashes);
  }

  if (!release.draft) {
    await verifyTag(api, tag, evidence.source);
    const latest = await api.get('/releases/latest');
    assert.equal(latest.id, id, 'Release is not latest.');
    assert.equal(latest.draft, false);
    checkRelease(latest, evidence, notes);
    checkAssets(latest.assets, evidence.hashes);
  }

  return release;
}

if (import.meta.main) {
  const env = process.env;
  assert.equal(env.GITHUB_REPOSITORY, repository);
  assert.equal(env.GITHUB_REF, 'refs/heads/main');
  assert.equal(env.GITHUB_RUN_ATTEMPT, '1');
  assert(env.GH_TOKEN);
  const plan = readPlan(env);
  const evidence = JSON.parse(
    readFileSync(join(env.RUNNER_TEMP, 'release-evidence.json'), 'utf8'),
  );

  const {hashes, ...context} = evidence;
  assert.deepEqual(
    context,
    releaseContext(env, plan),
    'Release evidence belongs to another build.',
  );

  const api = github(repository, env.GH_TOKEN);
  await requireCurrentRelease(api, process.cwd());
  const release = await publish({
    api,
    plan,
    evidence,
    operation: env.OPERATION,
    dir: join(env.RUNNER_TEMP, 'assets'),
    approvedId: env.RELEASE_ID,
    cloud: env.CLOUD_REVISION
      ? {revision: env.CLOUD_REVISION, digest: env.CLOUD_DIGEST}
      : undefined,
  });

  const repo = await api.get('');
  assert.equal(repo.full_name, repository);
  appendFileSync(
    env.GITHUB_OUTPUT,
    `id=${release.id}\nlive=${!release.draft}\npublic=${repo.visibility === 'public'}\n`,
  );

  const summary = [
    `## [${release.tag_name}](${release.html_url}) · ${release.draft ? 'draft' : 'published'} · ${repo.visibility}`,
    `${plan.previous.tag} → ${release.tag_name} · ${plan.target} · ${context.source}`,
    `[CI](https://github.com/${repository}/actions/runs/${context.ci}) · Build run ${context.build} · Release ID ${release.id}`,
    plan.notes,
    ...Object.entries(hashes).map(
      ([name, file]) => `- ${name} \`${file.digest}\``,
    ),
  ];

  if (
    release.draft &&
    env.AUTOPUBLISH !== 'true' &&
    env.OPERATION !== 'publish'
  )
    summary.push(
      `Approve with Release → publish using build run ${context.build}.`,
    );
  appendFileSync(env.GITHUB_STEP_SUMMARY, summary.join('\n\n') + '\n');
}
