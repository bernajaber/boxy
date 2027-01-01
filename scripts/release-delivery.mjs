// Exercise the same anonymous web, Atom and download routes as electron-updater.
// Uses GH_TOKEN only for api.github.com metadata calls to avoid the 60 req/hr
// unauthenticated rate limit on shared GitHub Actions runner IPs.
import assert from 'node:assert/strict';
import {appendFileSync} from 'node:fs';
import {setTimeout as sleep} from 'node:timers/promises';

import {
  filenames,
  hashStream,
  mapLimit,
  sha256,
  verifyMetadata,
} from './release-assets.mjs';
import {github, legacyRepository, repository} from './release-github.mjs';
import {checkAssets, publishedReceipt} from './release-publish.mjs';
import {versionOf} from './release-version.mjs';

async function download(request, url, accept = '*/*') {
  const res = await request(url, {
    headers: {Accept: accept},
    signal: AbortSignal.timeout(600_000),
  });

  if (!res.ok) throw new Error(`${url} returned ${res.status}`);

  return res;
}

async function checkRoutes(repo, tag, token, request) {
  const base = `https://github.com/${repo}/releases`;
  const feed = await download(request, `${base}.atom`, 'application/atom+xml');
  assert(
    (await feed.text()).includes(`/releases/tag/${tag}"`),
    `${tag} missing from ${repo} Atom feed.`,
  );

  const latest = await download(request, `${base}/latest`, 'application/json');
  assert.equal((await latest.json()).tag_name, tag);
  const notes = await github(repo, token, request).get('/releases?per_page=10');

  const entry = notes.find(
    r => !r.draft && !r.prerelease && versionOf(r.tag_name),
  );

  assert.equal(
    entry?.tag_name,
    tag,
    `Settings did not find ${tag} on ${repo}.`,
  );

  return entry;
}

async function checkBridge({
  tag,
  names,
  hashes,
  metadata,
  notesHash,
  token,
  request,
}) {
  for (const repo of [
    legacyRepository,
    'n8n-io/loop-releases',
    'riqwan/loop-releases',
  ]) {
    const old = await checkRoutes(repo, tag, token, request);
    checkAssets(old.assets, hashes);
    assert.equal(
      sha256(old.body.replaceAll('\r\n', '\n').trim()),
      notesHash,
      `The notes on ${repo} differ from the approved release.`,
    );

    const base = `https://github.com/${repo}/releases`;

    await mapLimit(Object.entries(metadata), 4, async ([name, bytes]) => {
      const url = `${base}/download/${tag}/${name}`;
      assert.equal(await (await download(request, url)).text(), bytes);
    });

    // Exercise the payload an installed Mac actually requests, as well as
    // the fixed installer link used under each historical repository name.
    const installer = repo === legacyRepository ? names.installer : names.loop;

    await mapLimit(
      [
        [`download/${tag}`, names.zip],
        ['latest/download', installer],
      ],
      2,
      async ([path, name]) => {
        const res = await download(request, `${base}/${path}/${name}`);
        assert.deepEqual(await hashStream(res.body), hashes[name]);
      },
    );
  }
}

export async function verifyDelivery({
  id,
  bridge = false,
  token,
  request = fetch,
} = {}) {
  const api = github(repository, token, request);
  assert.equal((await api.get('')).visibility, 'public');
  const published = await api.get('/releases?per_page=10');
  const latest = published.find(r => !r.draft && !r.prerelease);
  if (!latest && !id && !bridge) return null;
  const release = await api.get('/releases/latest');
  if (id) assert.equal(String(release.id), id, 'Wrong latest release ID.');
  assert.equal(latest?.id, release.id);
  const tag = release.tag_name;
  const version = versionOf(tag);
  assert(version, 'Expected a stable desktop release.');
  const entry = await checkRoutes(repository, tag, token, request);
  assert.equal(entry.body, release.body);
  const ref = await api.get(`/git/ref/tags/${tag}`);
  assert.equal(ref.object.sha, release.target_commitish);

  const names = filenames(version);
  const base = `https://github.com/${repository}/releases`;
  const hashes = {};
  const metadata = {};

  await mapLimit(Object.values(names), 4, async name => {
    const alias = [
      names.installer,
      names.loop,
      names.appImage,
      names.winInstaller,
    ].includes(name);

    const path = alias ? 'latest/download' : `download/${tag}`;
    const response = await download(request, `${base}/${path}/${name}`);

    if (name.endsWith('.yml')) {
      metadata[name] = await response.text();
      hashes[name] = await hashStream([Buffer.from(metadata[name])]);
    } else {
      hashes[name] = await hashStream(response.body);
    }
  });

  checkAssets(release.assets, hashes);
  await verifyMetadata(version, hashes, name => metadata[name]);
  const {notesHash} = publishedReceipt(release, hashes);
  if (bridge)
    await checkBridge({
      tag,
      names,
      hashes,
      metadata,
      notesHash,
      token,
      request,
    });

  return tag;
}

if (import.meta.main) {
  const {GH_TOKEN, RELEASE_ID, GITHUB_STEP_SUMMARY, GITHUB_ACTIONS} =
    process.env;

  const bridge = process.argv.includes('--bridge');

  for (let attempt = 1; ; attempt++) {
    try {
      const tag = await verifyDelivery({
        id: RELEASE_ID,
        bridge,
        token: GH_TOKEN,
      });

      const summary = tag
        ? `Verified anonymous delivery of ${tag}.`
        : 'No stable native release yet. Leave downloads on the existing feed.';

      console.log(summary);
      if (GITHUB_STEP_SUMMARY)
        appendFileSync(GITHUB_STEP_SUMMARY, summary + '\n');
      break;
    } catch (error) {
      if (GITHUB_ACTIONS !== 'true' || attempt >= 5) throw error;
      console.warn(error.message);
      await sleep(30_000);
    }
  }
}
