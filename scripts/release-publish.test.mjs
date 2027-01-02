import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

import {stringify} from 'yaml';

import {
  filenames,
  hashStream,
  releaseContext,
  stagedHashes,
  verifyMetadata,
  verifyPackagedFeed,
} from './release-assets.mjs';
import {verifyDelivery} from './release-delivery.mjs';
import {github, legacyRepository, repository} from './release-github.mjs';
import {publish} from './release-publish.mjs';

const source = 'a'.repeat(40);
const version = '0.1.94';
const tag = `v${version}`;
const names = filenames(version);
const sha512 = bytes => createHash('sha512').update(bytes).digest('base64');

async function fixture(t, target = 'desktop', previous = legacyRepository) {
  const dir = mkdtempSync(join(tmpdir(), 'werk-publish-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const write = (name, bytes) => writeFileSync(join(dir, name), bytes);
  const read = name => readFileSync(join(dir, name));
  write(names.dmg, 'stapled');
  write(names.installer, 'stapled');
  write(names.loop, 'stapled');
  write(names.cli, 'tarball');
  write(names.loopCli, 'tarball');
  write(names.zip, 'archive');
  write(names.map, 'map');
  write(names.linux, 'app');
  write(names.win, 'nsis');
  write(names.winMap, 'winmap');

  function manifest(files) {
    return stringify({
      version,
      path: files[0],
      sha512: sha512(read(files[0])),
      files: files.map(url => ({
        url,
        size: read(url).length,
        sha512: sha512(read(url)),
      })),
    });
  }

  write(names.macFeed, manifest([names.zip, names.dmg]));
  write(names.linuxFeed, manifest([names.linux]));
  write(names.winFeed, manifest([names.win]));
  const hashes = await stagedHashes(dir, version);
  await verifyMetadata(version, hashes, read);
  const plan = {
    version,
    notes: '- Signed release',
    previous: {repository: previous, tag: 'v0.1.93'},
    target,
  };

  const evidence = {
    ...releaseContext(
      {SOURCE: source, BUILD_RUN: '7', CI_RUN: '42', PLAN_HASH: 'b'.repeat(64)},
      plan,
    ),
    hashes,
  };

  const data = {
    release: null,
    legacyNotes: plan.notes,
    ref: null,
    files: new Map(),
    public: false,
    writes: [],
    failUpload: null,
    failPublish: false,
  };

  const token = 'only-for-private-requests';

  async function request(url, options) {
    const {pathname, hostname, searchParams} = new URL(url);
    const path = pathname.replace(`/repos/${repository}`, '');

    if (options.headers.Authorization) {
      assert.equal(options.headers.Authorization, `Bearer ${token}`);
      assert(['api.github.com', 'uploads.github.com'].includes(hostname));
    } else {
      assert(data.public, 'Premature anonymous check');
      assert.equal(options.method ?? 'GET', 'GET');
    }

    if (hostname === 'github.com') {
      if (pathname.endsWith('/releases.atom'))
        return new Response(
          `<feed><entry><link href="https://github.com/${repository}/releases/tag/${tag}"/></entry></feed>`,
        );
      if (pathname.endsWith('/releases/latest'))
        return Response.json({tag_name: tag});
      const name = pathname.split('/').at(-1);
      assert(data.files.has(name), name);

      return new Response(data.files.get(name));
    }

    if (options.method === 'GET') {
      if (path === '')
        return Response.json({
          visibility: data.public ? 'public' : 'private',
          permissions: {push: !!options.headers.Authorization},
        });

      if (path === '/releases') {
        const catalog = data.release ? [data.release] : [];
        if (previous === repository)
          catalog.push({id: 2, tag_name: plan.previous.tag});

        return Response.json(catalog);
      }

      if (path === '/tags')
        return Response.json(
          data.ref ? [{name: tag, commit: {sha: data.ref.object.sha}}] : [],
        );
      if (path === '/releases/1' || path === '/releases/latest')
        return Response.json(data.release);

      if (path.startsWith('/releases/assets/')) {
        const asset = data.release.assets.find(
          entry => entry.id === Number(path.split('/').at(-1)),
        );

        return new Response(data.files.get(asset.name));
      }

      if (path === `/git/ref/tags/${tag}`) return Response.json(data.ref);
      if (path.endsWith('/releases'))
        return Response.json([{...data.release, body: data.legacyNotes}]);
      assert.fail(url);
    }

    data.writes.push(path);

    if (options.method === 'DELETE') {
      assert(data.release.draft);
      const index = data.release.assets.findIndex(
        a => path === `/releases/assets/${a.id}`,
      );

      assert(index >= 0);
      const [asset] = data.release.assets.splice(index, 1);
      assert.equal(asset.state, 'starter');
      assert.equal(asset.size, 0);

      return new Response(null, {status: 204});
    }

    if (path === '/releases/1/assets') {
      assert(
        !data.release.assets.some(a => a.name === searchParams.get('name')),
      );

      assert.equal(hostname, 'uploads.github.com');
      const name = searchParams.get('name');
      const contents = Buffer.from(
        await new Response(options.body).arrayBuffer(),
      );

      assert.equal(Number(options.headers['Content-Length']), contents.length);
      assert(!data.files.has(name), 're-upload');
      if (name === data.failUpload) return new Response(null, {status: 502});
      data.files.set(name, contents);
      const {size, digest} = await hashStream([contents]);
      const file = {name, size, digest, state: 'uploaded', id: data.files.size};
      data.release.assets.push(file);

      return Response.json(file);
    }

    const body = JSON.parse(options.body);

    if (path === '/releases') {
      assert(!data.release);
      assert.equal(body.target_commitish, source);
      assert.equal(body.draft, true);
      data.release = {...body, id: 1, assets: []};

      return Response.json(data.release);
    }

    if (path === '/git/refs') {
      assert(!data.ref);
      assert.equal(body.ref, `refs/tags/${tag}`);
      data.ref = {object: {sha: body.sha, type: 'commit'}};

      return Response.json(data.ref);
    }

    assert.equal(path, '/releases/1');
    assert.equal(options.method, 'PATCH');
    assert.equal(body.make_latest, 'true');
    assert.equal(data.ref.object.sha, source);
    if (data.failPublish) return new Response(null, {status: 503});
    Object.assign(data.release, body);

    return Response.json(data.release);
  }

  const api = github(repository, token, request);
  const legacy = {
    all: async path => {
      assert.equal(
        previous,
        legacyRepository,
        'A native update must not use the legacy feed.',
      );

      return path === '/releases' ? [{tag_name: plan.previous.tag}] : [];
    },
  };

  const run = (operation, options = {}) =>
    publish({
      api,
      legacy,
      dir,
      plan,
      evidence,
      operation,
      approvedId: '1',
      ...options,
    });

  return {dir, write, read, run, data, evidence, request, token};
}

test('a nightly stages, promotes and verifies the same native build in one run', async t => {
  const {run, data, request, evidence} = await fixture(
    t,
    'desktop',
    repository,
  );

  data.public = true;
  const draft = await run('build');
  assert.equal(draft.draft, true);
  assert.equal(data.ref, null);
  assert.equal(draft.assets.length, Object.keys(names).length);
  const writes = data.writes.length;
  const release = await run('promote');
  assert.equal(release.id, draft.id);
  assert.equal(release.draft, false);
  assert.equal(data.ref.object.sha, evidence.source);
  assert.deepEqual(data.writes.slice(writes), ['/git/refs', '/releases/1']);
  assert.equal(await verifyDelivery({id: String(draft.id), request}), tag);
});

test('private draft → approval → public downloads uses identical bytes, no republish or public credentials', async t => {
  const {run, data, request, token} = await fixture(t);
  const draft = await run('build');
  assert.equal(draft.assets.length, Object.keys(names).length);
  assert.equal(draft.draft, true);
  assert.equal(data.ref, null);
  assert.equal((await run('publish')).draft, true);
  const release = await run('promote');
  assert.equal(release.draft, false);
  assert.equal(data.ref.object.sha, source);
  const writes = data.writes.length;
  await run('publish');
  await run('promote');
  data.public = true;
  assert.equal(await verifyDelivery({id: '1', request}), tag);
  assert.equal(await verifyDelivery({id: '1', token, request}), tag);
  assert.equal(await verifyDelivery({bridge: true, request}), tag);
  data.legacyNotes = 'different';
  await assert.rejects(verifyDelivery({bridge: true, request}), /notes/);
  assert.equal(data.writes.length, writes);
  await assert.rejects(verifyDelivery({id: '777', request}), /release ID/);
  data.files.set(names.zip, Buffer.from('changed'));
  await assert.rejects(verifyDelivery({request}), /digest/);
});

test('delivery verifies the fixed Windows installer download URL', async t => {
  const {run, data, request} = await fixture(t, 'desktop', repository);
  data.public = true;
  await run('build');
  await run('promote');
  const paths = [];
  await verifyDelivery({
    request: (url, options) => {
      paths.push(new URL(url).pathname);

      return request(url, options);
    },
  });

  assert.ok(
    paths.some(path =>
      path.endsWith('/releases/latest/download/Boxy-setup.exe'),
    ),
  );
});

test('visibility change with no published release is harmless and never performs a write', async t => {
  const {request, data} = await fixture(t);
  data.public = true;
  assert.equal(await verifyDelivery({request}), null);
  assert.equal(data.writes.length, 0);
});

test('recover resumes a partial draft after an interrupted upload, never overwrites files', async t => {
  const {run, data} = await fixture(t);
  data.failUpload = names.zip;
  await assert.rejects(run('build'), /502/);
  assert(data.files.size > 0 && data.files.size < 11);
  assert.equal(data.ref, null);
  await assert.rejects(run('publish'), /Missing release assets/);
  data.failUpload = null;
  await run('recover');
  assert.equal(data.files.size, Object.keys(names).length);
  assert.equal(data.release.draft, true);
});

test('only recovery can replace an empty starter left after a failed upload', async t => {
  const {run, data} = await fixture(t);
  data.failUpload = names.zip;
  await assert.rejects(run('build'), /502/);
  data.failUpload = null;
  const starter = {id: 500, name: names.zip, state: 'starter', size: 0};
  data.release.assets.push(starter);
  const before = data.writes.length;

  for (const operation of ['build', 'publish', 'promote']) {
    await assert.rejects(run(operation), /Incomplete upload/);
  }

  for (const change of [
    {size: 1},
    {state: 'uploaded'},
    {name: 'unknown'},
    {id: -1},
    {name: names.dmg},
  ]) {
    data.release.assets[data.release.assets.length - 1] = {
      ...starter,
      ...change,
    };

    await assert.rejects(run('recover'));
  }

  data.release.assets[data.release.assets.length - 1] = starter;
  data.release.assets.push({...starter, id: 501});
  await assert.rejects(run('recover'), /duplicate/);
  data.release.assets.pop();
  assert.equal(data.writes.length, before);

  await run('recover');
  assert.equal(data.writes[before], '/releases/assets/500');
  assert.equal(data.files.size, Object.keys(names).length);
  assert.equal(data.release.assets.length, Object.keys(names).length);
  assert(data.release.assets.every(a => a.state === 'uploaded'));
  const after = data.writes.length;
  await run('recover');
  assert.equal(data.writes.length, after);

  await run('promote');
  data.release.assets[0] = {...starter, name: data.release.assets[0].name};
  const published = data.writes.length;
  await assert.rejects(run('recover'), /Incomplete upload/);
  assert.equal(data.writes.length, published);
});

test('an interrupted publication can finish with the existing tag and original assets', async t => {
  const {run, data} = await fixture(t);
  await run('build');
  data.failPublish = true;
  await assert.rejects(run('promote'), /503/);
  assert.equal(data.ref.object.sha, source);
  assert.equal(data.release.draft, true);
  const checkpoint = data.writes.length;
  data.failPublish = false;
  await run('publish');
  await run('promote');
  assert.deepEqual(data.writes.slice(checkpoint), ['/releases/1']);
  assert.equal(data.release.draft, false);
});

test('rejects tampering before and after upload, a moved tag, and a different approval', async t => {
  const {run, data, evidence} = await fixture(t);
  await assert.rejects(run('build', {evidence: {...evidence, hashes: {}}}));
  assert.equal(data.writes.length, 0);
  await run('build');
  const original = data.release.body;
  data.release.body = 'changed';
  await assert.rejects(run('recover'), /does not match/);
  data.release.body = original;
  await assert.rejects(
    run('publish', {evidence: {...evidence, build: '12'}}),
    /does not match/,
  );

  await assert.rejects(run('promote', {approvedId: '2'}), /approval/);
  data.ref = {object: {sha: 'b'.repeat(40), type: 'commit'}};
  await assert.rejects(run('promote'), /tag has moved/);
  data.ref = null;
  data.files.set(names.dmg, Buffer.from('changed'));
  await assert.rejects(run('publish'), /Download mismatch/);
  data.release.assets[0].digest = 'incorrect';
  await assert.rejects(run('promote'), /Wrong digest/);
  assert.equal(data.release.draft, true);
  assert.equal(data.ref, null);
});

test('combined drafts need a verified serving revision and digest before promotion', async t => {
  const {run, data} = await fixture(t, 'all');
  await run('build');
  await assert.rejects(run('promote'), /Cloud rollout/);
  assert.equal(data.ref, null);
  const cloud = {revision: 'service-123', digest: 'sha256:' + '1'.repeat(64)};
  await assert.rejects(run('promote', {cloud}), /another commit/);
  assert.equal(data.ref, null);
  cloud.revision = `service-gh-${source}`;
  assert.equal((await run('promote', {cloud})).draft, false);
});

test('staging rejects stale feeds, mismatched aliases, empty files and unexpected assets', async t => {
  const {read, write, dir} = await fixture(t);
  const linux = read(names.linuxFeed);
  write(names.linuxFeed, linux.toString().replace(version, '0.1.91'));
  await assert.rejects(
    verifyMetadata(version, await stagedHashes(dir, version), read),
  );

  write(names.linuxFeed, linux);
  write(names.loop, 'changed');
  await assert.rejects(
    verifyMetadata(version, await stagedHashes(dir, version), read),
    /differs/,
  );

  write(names.map, '');
  await assert.rejects(stagedHashes(dir, version), /Empty/);
  write('unexpected', 'x');
  await assert.rejects(stagedHashes(dir, version), /Unexpected/);
});

test('stagedHashes materializes missing macOS DMG and CLI aliases from verified primaries', async t => {
  const {dir, read} = await fixture(t);
  rmSync(join(dir, names.installer));
  rmSync(join(dir, names.loop));
  rmSync(join(dir, names.loopCli));
  const hashes = await stagedHashes(dir, version);
  await verifyMetadata(version, hashes, read);
  assert.deepEqual(hashes[names.installer], hashes[names.dmg]);
  assert.deepEqual(hashes[names.loop], hashes[names.dmg]);
  assert.deepEqual(hashes[names.loopCli], hashes[names.cli]);
});

test('a supplied Linux alias must already match, and can never redirect a write', async t => {
  const {read, write, dir} = await fixture(t);
  write(names.appImage, 'other');
  await assert.rejects(
    verifyMetadata(version, await stagedHashes(dir, version), read),
    /differs/,
  );

  const alias = join(dir, names.appImage);
  rmSync(alias);
  symlinkSync(join(dir, names.zip), alias);
  await assert.rejects(stagedHashes(dir, version), /regular file/);
  assert.equal(read(names.zip).toString(), 'archive');
});

test('both packaged apps need the native anonymous GitHub provider', async t => {
  const {dir, write} = await fixture(t);
  const file = join(dir, 'app-update.yml');
  const feed = {provider: 'github', owner: 'bernajaber', repo: 'boxy'};
  write('app-update.yml', stringify(feed));
  await verifyPackagedFeed(file);

  for (const change of [
    {repo: 'werk-releases'},
    {private: true},
    {token: 'should-never-ship'},
    {owner: 'fork'},
  ]) {
    write('app-update.yml', stringify({...feed, ...change}));
    await assert.rejects(verifyPackagedFeed(file));
  }
});
