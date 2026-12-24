import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'werk-release-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const log = join(dir, 'commands');

  for (const cmd of ['gh', 'docker', 'gcloud', 'xcrun']) {
    writeFileSync(
      join(dir, cmd),
      `#!/bin/sh
echo "${cmd} $*" >> "$LOG"
if [ "${cmd} $1" = 'gcloud container' ]; then echo gke.example.invalid; fi
`,
      {mode: 0o755},
    );
  }

  return (script, args, env = {}) => {
    const path = fileURLToPath(new URL(`./${script}.mjs`, import.meta.url));
    const {status, stdout, stderr} = spawnSync(
      process.execPath,
      [path, ...args],
      {
        encoding: 'utf8',
        env: {
          PATH: dir,
          LOG: log,
          WERK_STAGE_DIR: dir,
          WERK_RELEASE_NOTES: '',
          LOOP_RELEASE_NOTES: '',
          ...env,
        },
      },
    );

    const commands = existsSync(log) ? readFileSync(log, 'utf8') : '';
    rmSync(log, {force: true});

    return {status, stdout, stderr, commands};
  };
}

test('invalid arguments never dispatch, check credentials or deploy', t => {
  const run = fixture(t);

  for (const [script, prefix] of [
    ['release', []],
    ['release', ['--cloud-only']],
    ['release-cloud', []],
    ['release-mac', []],
  ]) {
    for (const args of [
      ['--target'],
      ['--target='],
      ['--target', ''],
      ['--target', '--dry-run'],
      ['--target', '--cloud-only'],
      ['--target', 'bad'],
      ['--target=gke', '--target=cloud-run'],
      ['--unknown'],
      ['-x'],
      [''],
      ['patch', ''],
      ['patch', 'minor'],
      ['1.2.3; echo bad'],
      ['0.0.0'],
    ]) {
      const result = run(script, [...prefix, ...args]);
      const message = JSON.stringify({script, prefix, args, result});
      assert.equal(result.status, 1, message);
      assert.equal(result.commands, '', message);
    }
  }
});

test('a desktop preparation requires reviewed notes and cannot dispatch to GitHub', t => {
  const run = fixture(t);

  for (const args of [
    [],
    ['minor'],
    ['--desktop-only', 'major'],
    ['--mac-only', '1.0.0'],
  ]) {
    const missing = run('release', args);
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /--notes/);
    assert.equal(missing.commands, '');
  }

  for (const key of ['WERK_RELEASE_NOTES', 'LOOP_RELEASE_NOTES']) {
    const result = run('release', ['--desktop-only'], {
      [key]: 'nonexistent-notes.md',
    });

    assert.equal(result.status, 1);
    assert.match(result.stderr, /nonexistent-notes.md/);
    assert.equal(result.commands, '');
  }
});

test('the on-demand command targets main, previews safely and cannot include cloud changes', t => {
  const run = fixture(t);
  const command =
    'gh workflow run release.yml --repo bernajaber/boxy --ref main -f operation=release';

  const preview = run('release', ['--now', '--dry-run']);
  assert.equal(preview.status, 0, preview.stderr);
  assert(preview.stdout.includes(command));
  assert.equal(preview.commands, '');
  const dispatch = run('release', ['--now']);
  assert.equal(dispatch.status, 0, dispatch.stderr);
  assert.equal(dispatch.commands.trim(), command);

  for (const arg of [
    '--cloud-only',
    '--target=gke',
    '--notes=somewhere',
    'patch',
  ]) {
    const invalid = run('release', ['--now', arg]);
    assert.equal(invalid.status, 1);
    assert.equal(invalid.commands, '');
  }
});

test('cloud-only dispatches the Werk main workflow without a version', t => {
  const run = fixture(t);
  const command =
    'gh workflow run release.yml --repo bernajaber/boxy --ref main -f operation=cloud';

  const dry = run('release', [
    '--cloud-only',
    '--target',
    'cloud-run',
    '--dry-run',
  ]);

  assert.equal(dry.status, 0, dry.stderr);
  assert(dry.stdout.includes(command));
  assert.equal(dry.commands, '');
  const dispatch = run('release', ['--cloud-only']);
  assert.equal(dispatch.status, 0, dispatch.stderr);
  assert.equal(dispatch.commands.trim(), command);

  for (const bad of [
    '--desktop-only',
    '--mac-only',
    '--no-infra-pr',
    'minor',
  ]) {
    const rejected = run('release', ['--cloud-only', bad]);
    assert.equal(rejected.status, 1);
    assert.equal(rejected.commands, '');
  }
});

test('a local GKE dry run only checks prerequisites', t => {
  const result = fixture(t)('release', [
    '--cloud-only',
    '--target=gke',
    '--dry-run',
    '--no-infra-pr',
  ]);

  assert.equal(result.status, 0, result.stderr);
  assert.match(
    result.commands,
    /^docker buildx version\ngcloud auth print-access-token\ngcloud container clusters describe [^\n]+\n$/,
  );
});

test('release-cloud rejects --build-only with gke or a positional version', t => {
  const run = fixture(t);

  for (const args of [
    ['--target=gke', '--build-only'],
    ['--target=cloud-run', '--build-only', 'patch'],
    ['--target=cloud-run', '--build-only', '--no-infra-pr'],
  ]) {
    const result = run('release-cloud', args);
    assert.equal(result.status, 1);
    assert.equal(result.commands, '');
  }
});
