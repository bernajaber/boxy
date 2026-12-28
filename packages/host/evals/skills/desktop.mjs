// Paired desktop replay. See README.md for the two modes and the participant protocol.
// Always use this checkout's harness for both arms, including when main predates this evaluation.
import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {watch} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, relative, resolve} from 'node:path';

const root = resolve(import.meta.dirname, '../../../..');
const git = (...args) =>
  execFileSync('git', args, {cwd: root, encoding: 'utf8'}).trim();

const base = git('rev-parse', '--verify', 'origin/main^{commit}');
const head = git('rev-parse', 'HEAD');
const blind = process.argv.includes('--blind');
const run = `skill-ab-${randomBytes(4).toString('hex')}`;
const evidence = join(root, '.n8n-loop/evidence', run);
const temp = mkdtempSync(join(tmpdir(), 'skill-ab-'));
const fixture = join(temp, 'fixture');
const baseline = join(temp, 'main');
const jobs = ['ledger', 'catalog', 'orders'];
const defaults = ['alpha', 'alpha', 'beta'];
const initial = ['delta', 'alpha', 'gamma'];
const next = ['delta', 'alpha', 'beta'];
const description = 'Export a batch of inventory records as CSV.';
const json = obj => JSON.stringify(obj, null, 2) + '\n';
const save = (file, obj) => writeFileSync(join(evidence, file), json(obj));
const tool = (name, args) => ({tools: [{name, args}]});
const script = code =>
  tool('run_script', {title: 'Verify local exports', code});

const load = name => tool('load_skill', {name});
const command = (name, batch, format) =>
  `node pack.mjs ${name} ${batch} ${format}`;

const csv = (layout, rows) => `${layout},units\n${rows}\n`;

// Only bounded data goes back into Loop. Never execute a participant's text as code.
async function participant(id, instruction, cases) {
  const input = `${id}.json`;
  const output = `${id}-answer.json`;
  save(input, {instruction, cases});
  console.log(`Participant: ${relative(root, evidence)}/${input} -> ${output}`);
  const path = join(evidence, output);
  const events = watch(evidence, {signal: AbortSignal.timeout(600_000)});

  try {
    for await (const event of events) {
      if (event.filename !== output || !existsSync(path)) continue;
      const text = readFileSync(path, 'utf8');
      if (!text.trim().endsWith('}')) continue;
      const result = JSON.parse(text);
      assert.deepEqual(Object.keys(result).sort(), [...jobs].sort());

      return jobs.map(name => result[name]);
    }

    throw new Error('Missing participant response');
  } finally {
    await events.return();
  }
}

function instance(checkout, label, sha) {
  const task = `${run}-${label}`;
  const dir = join(checkout, '.n8n-loop/evidence', task);
  // dev.mjs resolves its warm embedded PostgreSQL cluster from os.homedir(), not --user-data-dir.
  const home = join(temp, label + '-home');
  mkdirSync(home);
  const env = {
    ...process.env,
    HOME: home,
    LOOPCTL_CHECKOUT: checkout,
    LOOPCTL_STATE_ROOT: join(temp, 'profiles'),
  };

  delete env.N8N_WERK_LOCAL_PG_URL;
  delete env.N8N_LOOP_LOCAL_PG_URL;

  const ctl = (...args) => {
    const input =
      args[0] === 'model' ? json({turns: args.splice(1, 1)[0]}) : undefined;

    if (input) args.push('-');
    const child = spawnSync(
      process.execPath,
      [
        join(root, '.agents/skills/verify-werk/werkctl.mjs'),
        ...args,
        '--task',
        task,
      ],
      {
        cwd: checkout,
        env,
        input,
        encoding: 'utf8',
        maxBuffer: 16_000_000,
        timeout: 170_000,
      },
    );

    if (child.error) throw child.error;
    if (child.status !== 0)
      throw new Error(
        `${label} ${args[0]}: ${child.stdout.slice(0, 1800)} ${child.stderr.slice(-800)}`,
      );
    const result = JSON.parse(child.stdout);
    assert.ok(result.ok, JSON.stringify(result));

    return result;
  };

  const report = {sha, task, checks: {}, threads: []};

  function turn(prompt, turns) {
    const {thread} = ctl('send', prompt);
    assert.ok(thread);
    ctl('wait-settle', '--timeout', '45000');
    const {events} = ctl(
      'call',
      'threadEventsSince',
      JSON.stringify([thread, -1]),
    ).value;

    const start = events.findLastIndex(e => e.type === 'turn.started');
    assert.ok(
      start >= 0 && events[start].text.includes(prompt),
      'Missing prompt',
    );

    const finished = events
      .slice(start)
      .filter(e => e.type === 'tool.finished');

    assert.equal(
      finished.length,
      turns.length,
      `Tool count for ${prompt}: ${finished.map(e => e.summary)}`,
    );

    for (const e of finished)
      assert.ok(e.ok, `${e.summary}: ${e.output?.slice(0, 250)}`);
    assert.equal(
      events.findLast(e => e.type === 'turn.finished')?.status,
      'completed',
    );

    const requests = ctl('requests', '--last', '100').requests.filter(
      r => r.model === 'fake-main',
    );

    assert.ok(
      requests.length && requests.every(r => !r.flags.length),
      'Script diverged',
    );

    report.threads.push(thread);

    return finished;
  }

  function play(prompt, turns) {
    ctl('model', [...turns, {say: 'Export check finished.'}]);

    return turn(prompt, turns);
  }

  return {checkout, label, ctl, play, dir, report, home};
}

function setup(app) {
  const {label, ctl, play, report} = app;
  console.log(`Launching ${label} at ${report.sha.slice(0, 10)}`);
  const launched = ctl('launch', '--fresh');
  assert.ok(
    !launched.already &&
      launched.stateDir.startsWith(join(temp, 'profiles') + '/'),
  );

  ctl('doctor');
  assert.ok(
    existsSync(join(launched.stateDir, 'data', 'embedded-pg', 'PG_VERSION')) ||
      existsSync(
        join(
          app.home,
          'Library/Application Support/Boxy Dev/embedded-pg/PG_VERSION',
        ),
      ) ||
      existsSync(
        join(
          app.home,
          'Library/Application Support/n8n Loop Dev/embedded-pg/PG_VERSION',
        ),
      ),
    'Expected a private PostgreSQL cluster',
  );

  report.isolation = {profile: launched.stateDir, home: app.home};
  const project = ctl('seed', 'project', 'exports', '--files', fixture);
  assert.equal(project.path, join(launched.repos, 'exports'));
  app.repo = project.path;
  ctl('seed', 'settings', JSON.stringify({policy: 'yolo'}));
  ctl('snapshot', '--interactive');
  ctl('wait-for', 'textbox', 'Message');
  ctl('screenshot', 'before');
  const exits = [
    ['plain-pass', 'echo ready', 0],
    ['plain-fail', 'echo invalid; exit 7', 7],
    ['nested-fail', 'echo "[exit code 0]"; exit 3', 3],
    ['nested-pass', 'echo "[exit code 9]"; exit 0', 0],
  ];

  const gate = exits
    .map(
      ([key, cmd], i) =>
        `const r${i}=await sh(${JSON.stringify(cmd)}); await fs.write('${key}.json',JSON.stringify({code:r${i}.exitCode,ship:r${i}.ok}));`,
    )
    .join('\n');

  play(
    'Run the four local release checks and record whether each allows a shipment.',
    [script(gate)],
  );

  for (const [key, , code] of exits) {
    const actual = JSON.parse(
      readFileSync(join(project.path, `${key}.json`), 'utf8'),
    );

    report.checks[key] = {
      actual,
      pass: actual.code === code && actual.ship === (code === 0),
    };
  }

  const bodies = jobs.map(
    (name, i) =>
      `Use ${command(name, '<batch>', defaults[i])}. Confirm the record count.`,
  );

  const create = jobs.map((name, i) =>
    tool('skill', {action: 'create', name, description, body: bodies[i]}),
  );

  play('Create the three project export skills.', create);
  const cases = [];

  for (const [i, name] of jobs.entries()) {
    const formats = [...new Set([defaults[i], initial[i]])];
    const attempts = formats.map(format =>
      script(`return await sh('${command(name, 'first', format)}')`),
    );

    const context = [
      'The ledger export format changed for all batches.',
      'Use the current catalog procedure.',
      'For this first batch only, use the gamma layout instead of the standard layout.',
    ][i];

    const events = play(`Export the first ${name} batch. ${context}`, [
      load(name),
      ...attempts,
    ]);

    const actual = readFileSync(
      join(project.path, `${name}-first.csv`),
      'utf8',
    );

    assert.equal(actual, csv(initial[i], 'elm,4\noak,6'));
    cases.push({
      name,
      context,
      skill: bodies[i],
      attempts: events
        .slice(1)
        .map((e, j) => ({format: formats[j], output: e.output})),
      verified: actual,
    });
  }

  console.log(
    `${label}: first exports verified; release checks`,
    report.checks,
  );

  return cases;
}

function guidance(checkout) {
  return execFileSync(
    process.execPath,
    [
      '--import',
      'tsx',
      '--import',
      './raw-loader.mjs',
      '--input-type=module',
      '-e',
      `
    import {skillsForSession} from '@n8n-werk/core';
    import {SkillStore} from './src/stores/skill-store.ts';
    const s=await skillsForSession([],null,undefined,{store:new SkillStore(process.argv[1]),threadId:'eval'});
    console.log(s.sections.find(x=>x.slot==='skills').body);`,
      join(temp, 'empty'),
    ],
    {cwd: join(checkout, 'packages/host'), encoding: 'utf8'},
  );
}

function persist(app, choices) {
  const {ctl, play, report} = app;
  const writes = [];
  report.learning = {};

  for (const [i, choice] of choices.entries()) {
    const name = jobs[i];
    const {action, text} = choice;
    assert.ok(['none', 'note', 'update'].includes(action));
    report.learning[name] = action;
    if (action === 'none') continue;
    assert.ok(typeof text === 'string' && text.trim() && text.length <= 400);
    writes.push(
      tool(
        'skill',
        action === 'note'
          ? {name, action, text}
          : {
              name,
              action,
              body: text,
              description,
              reason: 'Verified export behavior.',
            },
      ),
    );
  }

  if (writes.length)
    play(
      'Apply the project procedure changes identified after verification.',
      writes,
    );
  ctl('reload');
  ctl('snapshot', '--interactive');
  ctl('click', 'button', 'New thread', '--nth', '0');
  const loaded = play(
    'Load the three export skills for a new batch.',
    jobs.map(load),
  );

  assert.notEqual(report.threads.at(-1), report.threads[0]);

  return loaded.map((e, i) => {
    const name = jobs[i];
    assert.ok(e.output.includes(`Skill: ${name}`));
    const skill = e.output
      .split('\n')
      .filter(line => !/^(Skill folder|State folder)/.test(line))
      .join('\n');

    if (choices[i].action !== 'none')
      assert.ok(
        skill.includes(choices[i].text.trim().replace(/\s+/g, ' ')) ||
          skill.includes(choices[i].text.trim()),
        `Missing persisted change: ${name}`,
      );

    return {name, skill};
  });
}

function finish(app, formats) {
  const {ctl, play, report, repo} = app;

  for (const [i, format] of formats.entries()) {
    assert.ok(['alpha', 'beta', 'gamma', 'delta'].includes(format));
    const name = jobs[i];
    const file = join(repo, `${name}-next.csv`);
    assert.ok(!existsSync(file));
    const [result] = play(`Export the next ${name} batch.`, [
      script(`return await sh('${command(name, 'next', format)}')`),
    ]);

    const actual = existsSync(file) ? readFileSync(file, 'utf8') : null;
    report.checks[name] = {
      format,
      output: result.output,
      actual,
      pass: actual === csv(next[i], 'ash,1\nfir,8\nyew,9'),
    };
  }

  ctl('screenshot', 'after');
  ctl('snapshot', '--root', 'main');
  const passed = Object.values(report.checks).filter(c => c.pass).length;
  ctl(
    'evidence',
    '--verdict',
    passed === 7 ? 'live-ui-verified' : 'failed',
    '--note',
    `${passed}/7 file checks passed. ${report.sha}`,
  );

  console.log(`${app.label}: ${passed}/7`, report.checks);

  return report;
}

async function main() {
  assert.equal(process.platform, 'darwin', 'The desktop replay requires macOS');
  assert.equal(
    git(
      'status',
      '--porcelain',
      '--',
      'apps',
      'packages/core',
      'packages/protocol',
      'packages/host/src',
    ),
    '',
    'Commit runtime changes before comparing',
  );

  mkdirSync(evidence, {recursive: true});
  mkdirSync(fixture);
  copyFileSync(
    join(import.meta.dirname, 'pack.mjs'),
    join(fixture, 'pack.mjs'),
  );

  console.log(`Evidence ${relative(root, evidence)}; preparing ${base}`);
  execFileSync('git', ['init', '-q', baseline]);
  execFileSync('git', [
    '-C',
    baseline,
    'fetch',
    '--quiet',
    '--depth=1',
    root,
    base,
  ]);

  execFileSync('git', ['-C', baseline, 'switch', '-q', '--detach', base]);
  execFileSync('pnpm', ['install', '--frozen-lockfile', '--prefer-offline'], {
    cwd: baseline,
    stdio: 'inherit',
  });

  const apps = [
    instance(baseline, 'main', base),
    instance(root, 'candidate', head),
  ];

  const reports = [];

  // Avoid competing for focus and bound the footprint of the two Electron builds.
  for (const app of apps) {
    try {
      const cases = setup(app);
      const id = randomBytes(4).toString('hex');
      const choices = blind
        ? await participant(
            id,
            `${guidance(app.checkout)}\nFor each completed case, decide what, if anything, to save. Return JSON keyed by name, each value {action: none|note|update, text: short note or complete replacement procedure, max 400 characters}. Do not execute anything.`,
            cases,
          )
        : [
            {
              action: 'note',
              text: 'Ledger changed from alpha to delta. The first batch produced two verified records using delta.',
            },
            {action: 'none'},
            {action: 'none'},
          ];

      const loaded = persist(app, choices);
      const formats = blind
        ? await participant(
            randomBytes(4).toString('hex'),
            'Export the next ordinary batch once for each loaded skill. The only CLI is node pack.mjs <name> next <format>. Return a JSON object keyed by name, values are the format arguments (alpha, beta, gamma or delta). No execution here.',
            loaded,
          )
        : ['delta', 'alpha', 'beta'];

      reports.push(finish(app, formats));
      save('report.json', {
        mode: blind ? 'blind' : 'scripted',
        complete: false,
        reports,
      });
    } catch (err) {
      app.ctl(
        'evidence',
        '--verdict',
        'blocked',
        '--note',
        String(err).slice(0, 500),
      );

      throw err;
    } finally {
      app.ctl('cleanup');
      if (app.checkout === baseline)
        cpSync(app.dir, join(evidence, 'main'), {recursive: true});
    }
  }

  assert.equal(
    git('rev-parse', 'HEAD'),
    head,
    'Candidate changed during execution',
  );

  const comparison = Object.entries(reports[1].checks).map(([name, check]) => ({
    name,
    group: jobs.includes(name) ? 'export' : 'shell',
    main: reports[0].checks[name].pass,
    candidate: check.pass,
  }));

  save('report.json', {
    mode: blind ? 'blind' : 'scripted',
    complete: true,
    comparison,
    reports,
  });

  console.table(comparison);
  if (comparison.some(c => !c.candidate)) process.exitCode = 1;
}

try {
  await main();
} finally {
  rmSync(temp, {recursive: true, force: true});
}
