// Smoke-tests an installed `boxy` (scripts/package.mjs) against the verify-werk skill's fake model: --help, one -p
// run that boots its own host, the Terminal-Bench adapter's invocation on a fresh data folder, a search (the packaged
// ripgrep), a page check, and a -p run that attaches over host.sock to another `boxy` holding the data folder. The fake model is seeded through a host booted from this checkout.
//
//   node --import tsx --import @n8n-werk/host/raw-loader scripts/smoke.mjs [path/to/werk]
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';

import {connectHost} from '../src/host/connect.ts';

/** The scripted OpenAI-compatible model the app's verify-werk skill uses. */
const {createFakeModel} = await import(
  new URL(
    '../../../.agents/skills/verify-werk/fake-model/server.mjs',
    import.meta.url,
  ).href
);

const bin = process.argv[2] ?? 'boxy';
const home = realpathSync(mkdtempSync(join(tmpdir(), 'werk-smoke-')));
const dataDir = join(home, 'data');
const work = join(home, 'work');
mkdirSync(work, {recursive: true});
// Neither host may read the user's home; `boxy` gets no `rg` but its own.
process.env.HOME = home;

const env = {
  HOME: home,
  PATH: [dirname(bin), dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
  WERK_DATA_DIR: dataDir,
  WERK_BROWSER_HEADLESS: '1',
  DO_NOT_TRACK: '1',
  TELEMETRY_DISABLED: '1',
  WERK_TEST: '1',
};

const fake = createFakeModel();
await new Promise(resolve => fake.listen(0, '127.0.0.1', resolve));
const fakeUrl = `http://127.0.0.1:${fake.address().port}`;

async function script(turns) {
  const res = await fetch(`${fakeUrl}/__fake/script`, {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({script: {turns}}),
  });

  assert.equal(res.status, 200, await res.text());
}

/** Runs the installed `boxy` in the work folder; resolves to its exit code and output. */
function runCli(args) {
  const child = spawn(bin, args, {cwd: work, env});
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => (stdout += chunk));
  child.stderr.on('data', chunk => (stderr += chunk));

  return new Promise(resolve =>
    child.on('close', code => resolve({code, stdout, stderr})),
  );
}

function step(name, {code, stdout, stderr}, check) {
  assert.equal(code, 0, `${name}: exit ${code}\n${stdout}\n${stderr}`);
  check?.(stdout);
  console.log(`ok - ${name}`);
}

/** The tool results of a stream-json run. */
const finished = stdout =>
  stdout
    .trim()
    .split('\n')
    .map(line => JSON.parse(line))
    .filter(e => e.type === 'tool.finished');

// The fake model, added as the app's Settings page does.
const seeding = await connectHost({dataDir, env, loadCatalog: false});
let s = await seeding.client.invoke('addCredential', {
  name: 'Fake',
  providerId: 'custom',
  adapter: 'openai-compatible',
  baseURL: `${fakeUrl}/v1`,
  apiKey: 'fake',
});

const credentialId = s.credentials.find(c => c.name === 'Fake').id;
s = await seeding.client.invoke(
  'addModels',
  ['fake-main', 'fake-small'].map(modelId => ({
    kind: 'custom',
    name: modelId,
    modelId,
    credentialId,
    contextWindow: 200_000,
    reasoning: [],
  })),
);

const id = modelId => s.models.find(m => m.modelId === modelId).id;
await seeding.client.invoke('selectModel', id('fake-main'));
await seeding.client.invoke('updateSettings', {
  smallModelId: id('fake-small'),
  subagentModelId: id('fake-small'),
  observerModelId: id('fake-small'),
  policy: 'yolo',
});

await seeding.close();

try {
  step('boxy --help', await runCli(['--help']), out =>
    assert.match(out, /^Usage: boxy/),
  );

  await script([{expect: 'say hi', say: 'Hello from the fake model.'}]);
  step('boxy -p boots a host', await runCli(['-p', 'say hi']), out =>
    assert.equal(out, 'Hello from the fake model.\n'),
  );

  // As packages/core/scripts/tb41/adapter.py runs it: nothing seeded, the model and its endpoint from flags.
  const tb = ['--data-dir', join(home, 'tb-data')];
  step(
    'Terminal-Bench: boxy settings on a fresh data folder',
    await runCli([
      'settings',
      'set',
      'featureFlags',
      '{"scriptMode":true}',
      ...tb,
    ]),
  );

  // With no small model, background jobs (the title) ask the run's model too.
  await script(Array.from({length: 4}, () => ({say: 'Solved.'})));
  step(
    'Terminal-Bench: boxy -p --model <provider>/<model> --base-url',
    await runCli([
      '-p',
      'solve the task',
      '--model',
      'custom/fake-main',
      '--policy',
      'yolo',
      '--output',
      'stream-json',
      ...tb,
      '--base-url',
      `${fakeUrl}/v1`,
    ]),
    out => {
      const result = JSON.parse(out.trim().split('\n').at(-1));
      assert.equal(result.type, 'cli.result');
      assert.equal(result.status, 'completed');
      assert.equal(result.text, 'Solved.');
    },
  );

  writeFileSync(join(work, 'haystack.txt'), 'hay\nthe needle\nhay\n');
  await script([
    {
      expect: 'find the needle',
      tools: [
        {
          name: 'run_script',
          args: {
            title: 'search for needle',
            code: "return (await fs.search('needle')).map(m => `${m.path}:${m.line}`).join('\\n');",
          },
        },
      ],
    },
    {expect: 'haystack.txt:2', say: 'Found it.'},
  ]);

  step(
    'search runs the packaged ripgrep',
    await runCli(['-p', 'find the needle']),
    out => assert.equal(out, 'Found it.\n'),
  );

  await script([
    {
      expect: 'show a page',
      tools: [
        {name: 'show_page', args: {title: 'Smoke', html: '<h1>Smoke</h1>'}},
      ],
    },
    {say: 'Shown.'},
  ]);

  const page = await runCli(['-p', 'show a page', '--output', 'stream-json']);
  const [shown] = finished(page.stdout);

  if (shown?.output?.includes('playwright-core install chromium'))
    console.log('skip - page check: no Chromium here');
  else
    step('show_page checks the page', page, () =>
      assert.equal(shown?.ok, true, shown?.output),
    );

  // One `boxy` holds the data folder through a slow command; a second attaches to it.
  await script([
    {
      expect: 'hold the folder',
      tools: [
        {
          name: 'run_script',
          args: {title: 'Wait', code: "await sh('sleep 8');"},
        },
      ],
    },
    {expect: 'attached', say: 'Attached.'},
    {say: 'Held.'},
  ]);

  const holding = runCli(['-p', 'hold the folder']);

  for (;;) {
    const state = await (await fetch(`${fakeUrl}/__fake/state`)).json();
    if (state.cursor >= 1 && existsSync(join(dataDir, 'host.sock'))) break;
    await new Promise(resolve => setTimeout(resolve, 200));
  }

  step(
    'boxy -p attaches over host.sock',
    await runCli(['-p', 'attached']),
    out => assert.equal(out, 'Attached.\n'),
  );

  step('the holding boxy finishes its own run', await holding, out =>
    assert.equal(out, 'Held.\n'),
  );
} finally {
  fake.close();
}
