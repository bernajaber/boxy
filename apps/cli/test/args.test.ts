import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {Writable} from 'node:stream';
import {test} from 'node:test';

import {parseCliArgs} from '../src/args.ts';

test('parseCliArgs leaves the thread settings to the app', () => {
  const opts = parseCliArgs(['-p', 'hello world'], {}, '/tmp/work');

  assert.equal(opts.help, false);
  assert.equal(opts.command, 'run');
  assert.equal(opts.prompt, 'hello world');
  assert.equal(opts.cwd, resolve('/tmp/work'));
  assert.equal(opts.model, undefined);
  assert.equal(opts.effort, undefined);
  assert.equal(opts.policy, undefined);
  assert.equal(opts.contextLimit, undefined);
  assert.equal(opts.output, 'text');
  assert.equal(opts.dataDir, undefined);
  assert.equal(opts.local, false);
  assert.equal(opts.baseUrl, undefined);
});

test('ephemeral runs cannot attach, resume or target a saved data folder', () => {
  const flags = ['--ephemeral'];
  const options = parseCliArgs(flags, {}, '/w');
  assert.ok(options.local && options.oneShot);
  assert.deepEqual(
    options,
    parseCliArgs([...flags, '--local', '--one-shot'], {}, '/w'),
  );

  for (const args of [
    [...flags, 'resume', 'id'],
    ['--review-profile', '--policy', 'read-only'],
    [...flags, '--review-profile'],
    [...flags, '--review-profile', '--policy', 'yolo'],
    ['--skills-dir', 'bundle'],
    [...flags, '--skills', '[]'],
    [...flags, '--skills-dir', 'a', '--skills-dir', 'b'],
    [...flags, '--skills-dir', 'a', '--skills', '[]', '--skills', '[]'],
    ['-p', 'task', '--model', 'a/main', '--enable-model', 'a/child'],
    ['--mcp-config', 'run.json'],
    [...flags, '--mcp-config', 'a', '--mcp-config', 'b'],
    [...flags, '--mcp-config', ''],
    [...flags, '--data-dir', 'saved'],
    [...flags, '--server', 'http://localhost:9999'],
  ])
    assert.throws(() => parseCliArgs(args, {}, '/w'), /--ephemeral/);
  assert.equal(
    parseCliArgs(flags, {LOOP_DATA_DIR: '/saved'}, '/w').dataDir,
    undefined,
  );
});

test('--enable-model requires qualified models and cannot redirect another provider to a proxy', () => {
  const flags = ['--ephemeral', '--enable-model'];
  const env = {LOOP_MODEL: 'gateway/a/main'};

  for (const value of [
    '',
    'child',
    '/child',
    'gateway/',
    'gateway//child',
    'gateway/ a',
  ])
    assert.throws(() => parseCliArgs([...flags, value], env), /--enable-model/);

  assert.throws(() => parseCliArgs([...flags, 'gateway/child'], {}), /--model/);
  assert.throws(
    () =>
      parseCliArgs(
        [...flags, 'other/child', '--base-url', 'http://localhost'],
        env,
      ),
    /same provider/,
  );
});

test('parseCliArgs parses the host flags', () => {
  const opts = parseCliArgs(
    [
      '--prompt',
      'fix bug',
      '--cwd',
      'sub/dir',
      '--model',
      'Claude Opus',
      '--effort',
      'max',
      '--policy',
      'ask',
      '--context-limit',
      '150_000',
      '--output',
      'stream-json',
      '--data-dir',
      'data',
      '--local',
    ],
    {LOOP_DATA_DIR: '/env'},
    '/tmp/work',
  );

  assert.equal(opts.command, 'run');
  assert.equal(opts.prompt, 'fix bug');
  assert.equal(opts.cwd, resolve('/tmp/work/sub/dir'));
  assert.equal(opts.model, 'Claude Opus');
  assert.equal(opts.effort, 'max');
  assert.equal(opts.policy, 'ask');
  assert.equal(opts.contextLimit, 150_000);
  assert.equal(opts.output, 'stream-json');
  assert.equal(opts.dataDir, resolve('/tmp/work/data'));
  assert.equal(opts.local, true);
});

test('parseCliArgs picks the command: chat, a subcommand, or a run', () => {
  assert.equal(parseCliArgs([], {}, '/w').command, 'chat');
  assert.equal(
    parseCliArgs([], {LOOP_DATA_DIR: 'd'}, '/w').dataDir,
    resolve('/w/d'),
  );

  const threads = parseCliArgs(['threads', '--all'], {}, '/w');
  assert.equal(threads.command, 'threads');
  assert.equal(threads.all, true);

  const set = parseCliArgs(['settings', 'set', 'model', 'Fake main'], {}, '/w');
  assert.equal(set.command, 'settings');
  assert.deepEqual(set.args, ['set', 'model', 'Fake main']);

  assert.deepEqual(parseCliArgs(['resume', 'abc'], {}, '/w').args, ['abc']);
  assert.equal(
    parseCliArgs(['login', '--server', 'http://x'], {}, '/w').server,
    'http://x',
  );

  // Words that aren't a command are the prompt, as before.
  const run = parseCliArgs(['list', 'the', 'files'], {}, '/w');
  assert.equal(run.command, 'run');
  assert.equal(run.prompt, 'list the files');
  // With -p, a command's name among the other words doesn't make it that command.
  assert.equal(parseCliArgs(['-p', 'go', 'threads'], {}, '/w').command, 'run');
});

test('parseCliArgs takes --base-url, and no longer the old harness’s flags', () => {
  const opts = parseCliArgs(
    [
      '-p',
      'task',
      '--model',
      'anthropic/claude-opus-5-5',
      '--base-url',
      'http://host.docker.internal:8080/v1',
    ],
    {},
    '/tmp/work',
  );

  assert.equal(opts.baseUrl, 'http://host.docker.internal:8080/v1');

  for (const flag of ['--standalone', '--no-session-persistence'])
    assert.throws(() => parseCliArgs(['-p', 'x', flag]), /Unknown option/);
});

test('parseCliArgs rejects invalid flag values', () => {
  assert.throws(
    () => parseCliArgs(['-p', 'hi', '--policy', 'invalid']),
    /Invalid --policy/,
  );

  assert.throws(
    () => parseCliArgs(['-p', 'hi', '--output', 'xml']),
    /Invalid --output/,
  );

  assert.throws(
    () => parseCliArgs(['-p', 'hi', '--effort', 'ultra']),
    /Invalid --effort/,
  );

  assert.throws(
    () => parseCliArgs(['-p', 'hi', '--context-limit', 'lots']),
    /Invalid --context-limit/,
  );
});

test('boxy --version prints the release version and exits without a host', async () => {
  const {main} = await import('../src/main.ts');
  const out: string[] = [];
  const sink = new Writable({
    write(chunk, _enc, done) {
      out.push(String(chunk));
      done();
    },
  });

  const code = await main(['--version'], {
    stdin: process.stdin,
    stdout: sink,
    stderr: sink,
    env: {},
    cwd: '/w',
    connect: () => assert.fail('--version must not reach the host'),
  });

  assert.equal(code, 0);
  // Run from source, which scripts/build.mjs hasn't given a release version.
  assert.deepEqual(out, ['dev\n']);
  assert.equal(parseCliArgs(['--version'], {}, '/w').version, true);
});
