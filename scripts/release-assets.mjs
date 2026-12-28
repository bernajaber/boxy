import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {
  constants,
  copyFileSync,
  createReadStream,
  lstatSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import {join} from 'node:path';

import {repository} from './release-github.mjs';
import {readPlan} from './release-plan.mjs';
import {versionOf} from './release-version.mjs';

export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

export async function mapLimit(items, concurrency, fn) {
  const list = [...items];
  const results = Array.from({length: list.length});
  let next = 0;
  let error;

  async function worker() {
    while (error === undefined && next < list.length) {
      const index = next++;

      try {
        results[index] = await fn(list[index], index);
      } catch (err) {
        if (error === undefined) error = err;
      }
    }
  }

  await Promise.all(
    Array.from({length: Math.min(concurrency, list.length)}, worker),
  );

  if (error !== undefined) throw error;

  return results;
}

export function filenames(version) {
  assert(versionOf(`v${version}`), 'Invalid asset version.');
  const mac = `Boxy-${version}-mac`;

  return {
    dmg: `${mac}.dmg`,
    installer: 'Boxy-mac.dmg',
    loop: 'Loop-mac.dmg',
    zip: `${mac}.zip`,
    map: `${mac}.zip.blockmap`,
    macFeed: 'latest-mac.yml',
    cli: `werk-cli-${version}.tgz`,
    loopCli: `loop-cli-${version}.tgz`,
    linux: `Boxy-${version}-linux-x86_64.AppImage`,
    appImage: 'Boxy-linux-x86_64.AppImage',
    linuxFeed: 'latest-linux.yml',
    win: `n8n-Werk-${version}-setup.exe`,
    winInstaller: 'n8n-Werk-setup.exe',
    winMap: `n8n-Werk-${version}-setup.exe.blockmap`,
    winFeed: 'latest.yml',
  };
}

export async function verifyPackagedFeed(path) {
  const {parse} = await import('yaml');
  const config = parse(readFileSync(path, 'utf8'));
  assert.equal(config.provider, 'github');
  assert.equal(`${config.owner}/${config.repo}`, repository);
  assert(
    !config.private &&
      !config.token &&
      (!config.host || config.host === 'github.com') &&
      (!config.protocol || config.protocol === 'https'),
    'Updates must work with anonymous access to github.com.',
  );
}

export async function hashStream(stream) {
  const sha256 = createHash('sha256');
  const sha512 = createHash('sha512');
  let size = 0;

  for await (const bytes of stream) {
    size += bytes.length;
    sha256.update(bytes);
    sha512.update(bytes);
  }

  assert(size, 'Empty release asset.');

  return {
    size,
    digest: `sha256:${sha256.digest('hex')}`,
    sha512: sha512.digest('base64'),
  };
}

// One set of invariants for the staged files and the actual public downloads.
export async function verifyMetadata(version, hashes, read) {
  const {parse} = await import('yaml');
  const names = filenames(version);
  assert.deepEqual(Object.keys(hashes).sort(), Object.values(names).sort());

  for (const [name, alias] of [
    [names.dmg, names.installer],
    [names.dmg, names.loop],
    [names.cli, names.loopCli],
    [names.linux, names.appImage],
    [names.win, names.winInstaller],
  ]) {
    assert.deepEqual(
      hashes[name],
      hashes[alias],
      `${alias} differs from ${name}`,
    );
  }

  for (const [feed, payloads] of [
    [names.macFeed, [names.zip, names.dmg]],
    [names.linuxFeed, [names.linux]],
    [names.winFeed, [names.win]],
  ]) {
    const bytes = await read(feed);
    assert.equal(
      `sha256:${sha256(bytes)}`,
      hashes[feed].digest,
      `${feed} changed`,
    );

    const info = parse(bytes.toString());
    assert.equal(info.version, version);
    assert.equal(info.path, payloads[0]);
    assert.equal(info.sha512, hashes[info.path].sha512);
    assert.deepEqual(info.files.map(f => f.url).sort(), [...payloads].sort());

    for (const {url, size, sha512} of info.files) {
      assert.equal(size, hashes[url].size, `Wrong size for ${url}`);
      assert.equal(sha512, hashes[url].sha512, `Wrong SHA-512 for ${url}`);
    }
  }
}

export async function stagedHashes(dir, version) {
  const names = filenames(version);
  // Avoid storing duplicate desktop installers and CLI tarballs in Actions.
  const existing = new Set(readdirSync(dir));

  for (const [source, aliases, label] of [
    [names.dmg, [names.installer, names.loop], 'macOS DMG'],
    [names.cli, [names.loopCli], 'CLI tarball'],
    [names.linux, [names.appImage], 'AppImage'],
    [names.win, [names.winInstaller], 'Windows NSIS installer'],
  ]) {
    const srcPath = join(dir, source);
    assert(lstatSync(srcPath).isFile(), `Expected a regular ${label}.`);

    for (const alias of aliases) {
      if (!existing.has(alias)) {
        copyFileSync(srcPath, join(dir, alias), constants.COPYFILE_EXCL);
        existing.add(alias);
      }
    }
  }

  assert.deepEqual(
    readdirSync(dir).sort(),
    Object.values(names).sort(),
    'Unexpected release files.',
  );

  const entries = await mapLimit(Object.values(names), 4, async name => {
    const file = join(dir, name);
    assert(lstatSync(file).isFile(), `Expected a regular file: ${name}`);

    return [name, await hashStream(createReadStream(file))];
  });

  return Object.fromEntries(entries);
}

export function releaseContext(env, plan) {
  return {
    repository,
    source: env.SOURCE,
    build: env.BUILD_RUN,
    ci: env.CI_RUN,
    planHash: env.PLAN_HASH,
    version: plan.version,
    target: plan.target,
    notesHash: sha256(plan.notes),
  };
}

if (import.meta.main) {
  const {RUNNER_TEMP, VERSION, OPERATION} = process.env;
  const dir = join(RUNNER_TEMP, 'assets');
  const hashes = await stagedHashes(dir, VERSION);
  await verifyMetadata(VERSION, hashes, name => readFileSync(join(dir, name)));

  if (OPERATION === 'build') {
    const plan = readPlan(process.env);
    const context = releaseContext(process.env, plan);
    writeFileSync(
      join(RUNNER_TEMP, 'release-evidence.json'),
      JSON.stringify({...context, hashes}),
    );
  }

  console.log(`Verified every staged asset for ${VERSION}.`);
}
