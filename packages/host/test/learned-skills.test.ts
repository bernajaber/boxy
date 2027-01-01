import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {
  existsSync,
  readFileSync,
  mkdtempSync,
  realpathSync,
  writeFileSync,
  mkdirSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

import {
  listSkills,
  skillPass,
  skillRoots,
  skillsForSession,
} from '@n8n-werk/core';
import {LOAD_SKILL, type CoreEvent, WRITE_SKILL} from '@n8n-werk/protocol';

import {SkillWatch} from '../src/memory/skill-watch';
import {SkillStores, scopeFolder} from '../src/stores/skill-store';

const DAY = 24 * 60 * 60_000;
const ctx = {} as never;

function setup() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'loop-learned-')));
  const stores = new SkillStores(join(base, 'data'), () => [
    'sk-saved-secret-value',
  ]);

  const store = stores.for({kind: 'repo', remote: 'github.com/acme/app'});
  const project = join(base, 'project');
  mkdirSync(project, {recursive: true});

  return {base, stores, store, project};
}

const thread = {actor: 'thread:t1' as const};

test('a scope keeps its skills in its own folder, shared by every checkout of the repository', () => {
  const {stores} = setup();
  const a = stores.for({kind: 'repo', remote: 'github.com/acme/app'});
  const b = stores.for({kind: 'repo', remote: 'github.com/acme/app'});
  const other = stores.for({kind: 'workspace', workspaceId: 'p1'});
  assert.equal(a.dir, b.dir);
  assert.notEqual(a.dir, other.dir);
  assert.match(
    scopeFolder({kind: 'repo', remote: 'github.com/acme/app'}),
    /^[\w.-]+$/,
  );
});

test('learned skills are listed between global and project ones, and a repo skill of the same name hides one', async () => {
  const {store, project} = setup();
  await store.writeSkill(
    'deploy',
    {description: 'Learned deploy.', body: '1. Ship.'},
    thread,
  );

  await store.writeSkill(
    'release',
    {description: 'Cuts a release.', body: '1. Tag.'},
    thread,
  );

  mkdirSync(join(project, '.agents/skills/deploy'), {recursive: true});
  writeFileSync(
    join(project, '.agents/skills/deploy/SKILL.md'),
    '---\ndescription: The team deploy.\n---\nTeam.',
  );

  const {sections} = await skillsForSession(
    [project],
    join(project, 'no-home'),
    undefined,
    {
      store,
      threadId: 't1',
    },
  );

  assert.deepEqual(sections?.[0]?.context?.split('\n'), [
    '- deploy: The team deploy. (this workspace)',
    '- release: Cuts a release. (learned)',
  ]);

  // The Skills page sees them under their own label; the store's hidden folders aren't skills.
  await store.addNote('release', 'Push the tag too.', thread);
  const view = await listSkills(
    'p',
    skillRoots([project], join(project, 'no-home'), undefined, store.dir),
  );

  const learned = view.skills
    .filter(s => s.scope === 'learned')
    .map(s => [s.name, s.location]);

  assert.deepEqual(learned, [
    ['deploy', 'Learned by Boxy'],
    ['release', 'Learned by Boxy'],
  ]);

  assert.deepEqual(view.problems, []);
});

test('the agent creates, changes, notes on and restores a learned skill, and loading it shows notes and state folder', async () => {
  const {store, project} = setup();
  const {tools, subagent} = await skillsForSession(
    [project],
    join(project, 'no-home'),
    undefined,
    {
      store,
      threadId: 't1',
    },
  );

  assert.deepEqual(Object.keys(subagent?.tools ?? {}), [LOAD_SKILL]);
  const skill = tools[WRITE_SKILL]!;
  const load = tools[LOAD_SKILL]!;

  const created = await skill.run(
    {
      action: 'create',
      name: 'run-migrations',
      description: 'Runs database migrations.',
      body: '1. pnpm db:migrate',
    },
    ctx,
  );

  assert.ok(created.ok, created.output);
  assert.ok(
    (
      await skill.run(
        {
          action: 'write_file',
          name: 'run-migrations',
          file: 'scripts/check.sh',
          body: 'echo ok',
        },
        ctx,
      )
    ).ok,
  );

  assert.ok(
    (
      await skill.run(
        {
          action: 'update',
          name: 'run-migrations',
          description: 'Runs database migrations.',
          body: '1. pnpm db:migrate --dry-run\n2. pnpm db:migrate',
          reason: 'Dry run first caught a bad migration.',
        },
        ctx,
      )
    ).ok,
  );

  assert.ok(
    (
      await skill.run(
        {
          action: 'note',
          name: 'run-migrations',
          text: 'Needs the dev database up.',
        },
        ctx,
      )
    ).ok,
  );

  assert.equal(await store.version('run-migrations'), 2);

  const loaded = await load.run({name: 'run-migrations'}, ctx);
  assert.match(loaded.output, /--dry-run/);
  assert.match(loaded.output, /Needs the dev database up\./);
  assert.match(loaded.output, /scripts\/check\.sh/);
  assert.ok(loaded.output.includes(store.stateDir('run-migrations')));

  const restored = await skill.run(
    {
      action: 'restore',
      name: 'run-migrations',
      version: 1,
      reason: 'The dry run flag broke.',
    },
    ctx,
  );

  assert.ok(restored.ok, restored.output);
  assert.doesNotMatch((await store.read('run-migrations'))!, /dry-run/);
  assert.equal(await store.version('run-migrations'), 3);

  // Deleted, then brought back whole, with its script.
  assert.ok(
    (
      await skill.run(
        {action: 'delete', name: 'run-migrations', reason: 'Trying it.'},
        ctx,
      )
    ).ok,
  );

  assert.deepEqual(await store.names(), []);
  await store.restore('run-migrations', 3, {actor: 'user'});
  assert.deepEqual(await store.files('run-migrations'), ['scripts/check.sh']);
});

test('a repo skill whose name no folder can take loads, takes notes and shows no state folder', async () => {
  const {store, project} = setup();

  // Two names that clean up alike, and a learned skill named like the cleaned-up one.
  for (const [folder, name] of [
    ['foo', 'n8n:foo'],
    ['foo2', 'n8n.foo'],
  ]) {
    mkdirSync(join(project, `.agents/skills/${folder}`), {recursive: true});
    writeFileSync(
      join(project, `.agents/skills/${folder}/SKILL.md`),
      `---\nname: ${name}\ndescription: Foo.\n---\nDo foo.`,
    );
  }

  await store.writeSkill(
    'n8n-foo',
    {description: 'Learned foo.', body: '1. Foo.'},
    thread,
  );

  const {tools} = await skillsForSession(
    [project],
    join(project, 'no-home'),
    undefined,
    {store, threadId: 't1'},
  );

  const load = tools[LOAD_SKILL]!;
  const skill = tools[WRITE_SKILL]!;

  const first = await load.run({name: 'n8n:foo'}, ctx);
  assert.ok(first.ok, first.output);
  assert.match(first.output, /Do foo\./);
  assert.doesNotMatch(first.output, /State folder/);

  const noted = await skill.run(
    {action: 'note', name: 'n8n:foo', text: 'Run it twice.'},
    ctx,
  );

  assert.ok(noted.ok, noted.output);
  const again = await load.run({name: 'n8n:foo'}, ctx);
  assert.match(again.output, /Run it twice\./);

  // The notes stay with that skill alone.
  assert.equal(await store.notes('n8n.foo'), '');
  assert.equal(await store.notes('n8n-foo'), '');
  assert.match((await load.run({name: 'n8n-foo'}, ctx)).output, /State folder/);

  assert.deepEqual(await store.tracked(), ['n8n-foo', 'n8n:foo']);
});

test('a note on a namespaced skill by its bare name is kept under the listed name and shown on load; a learned skill still needs a plain name', async () => {
  const {store, project} = setup();
  mkdirSync(join(project, '.agents/skills/create-pr'), {recursive: true});
  writeFileSync(
    join(project, '.agents/skills/create-pr/SKILL.md'),
    '---\nname: n8n:create-pr\ndescription: Opens a PR.\n---\nOpen it.',
  );

  const {tools} = await skillsForSession(
    [project],
    join(project, 'no-home'),
    undefined,
    {store, threadId: 't1'},
  );

  const load = tools[LOAD_SKILL]!;
  const skill = tools[WRITE_SKILL]!;

  const noted = await skill.run(
    {action: 'note', name: 'create-pr', text: 'Draft first.'},
    ctx,
  );

  assert.ok(noted.ok, noted.output);
  assert.equal(noted.summary, 'Noted on skill n8n:create-pr');
  assert.match(await store.notes('n8n:create-pr'), /Draft first\./);
  assert.equal(await store.notes('create-pr'), '');

  for (const name of ['create-pr', 'n8n:create-pr']) {
    const loaded = await load.run({name}, ctx);
    assert.ok(loaded.ok, loaded.output);
    assert.match(loaded.output, /Draft first\./);
  }

  const created = await skill.run(
    {action: 'create', name: 'a:b', description: 'A.', body: 'B.'},
    ctx,
  );

  assert.equal(created.ok, false);
  assert.match(created.output, /lowercase words joined by -/);
  assert.deepEqual(await store.names(), []);
});

test('the tool refuses what it must: repo skills, secrets, paths outside the folder', async () => {
  const {store, project} = setup();
  mkdirSync(join(project, '.agents/skills/team'), {recursive: true});
  writeFileSync(
    join(project, '.agents/skills/team/SKILL.md'),
    '---\ndescription: Team.\n---\nTeam.',
  );

  const {tools} = await skillsForSession(
    [project],
    join(project, 'no-home'),
    undefined,
    {store, threadId: 't1'},
  );

  const skill = tools[WRITE_SKILL]!;

  const repo = await skill.run(
    {action: 'update', name: 'team', description: 'x', body: 'y', reason: 'z'},
    ctx,
  );

  assert.equal(repo.ok, false);
  assert.match(repo.output, /note/i);
  // A note on a repo skill is fine: it is kept beside the learned ones, not in the repository.
  assert.ok(
    (
      await skill.run(
        {action: 'note', name: 'team', text: 'Step 2 is out of date.'},
        ctx,
      )
    ).ok,
  );

  assert.match(await store.notes('team'), /out of date/);
  assert.equal(
    existsSync(join(project, '.agents/skills/team/notes.md')),
    false,
  );

  const secret = await skill.run(
    {
      action: 'create',
      name: 'leaky',
      description: 'Leaks.',
      body: 'export TOKEN=sk-saved-secret-value',
    },
    ctx,
  );

  assert.equal(secret.ok, false);
  assert.match(secret.output, /secret/);

  await store.writeSkill('ok', {description: 'Fine.', body: 'Fine.'}, thread);
  for (const file of ['../escape.sh', '/etc/passwd', '.hidden', 'a/../../b'])
    assert.equal(
      (
        await skill.run(
          {action: 'write_file', name: 'ok', file, body: 'x'},
          ctx,
        )
      ).ok,
      false,
      file,
    );
});

test('the watch records each use: used when the turn ran to its end, corrected with what the user said', async () => {
  const {store} = setup();
  await store.writeSkill(
    'deploy',
    {description: 'Deploys.', body: '1. Ship.'},
    thread,
  );

  const watch = new SkillWatch({storeFor: () => store});
  const base = {threadId: 't1', turnId: 'u1'} as const;

  const turn = (events: Partial<CoreEvent>[]) => {
    for (const e of events) watch.onEvent('t1', {...base, ...e} as CoreEvent);
  };

  turn([
    {type: 'turn.started', text: 'Deploy to staging'},
    {
      type: 'tool.started',
      callId: 'c1',
      tool: LOAD_SKILL,
      input: {name: 'deploy'},
    },
    {type: 'tool.finished', callId: 'c1', ok: true, summary: ''},
    {type: 'turn.finished', status: 'completed'} as Partial<CoreEvent>,
  ]);

  turn([
    {type: 'turn.started', text: 'Deploy to prod'},
    {
      type: 'tool.started',
      callId: 'c2',
      tool: LOAD_SKILL,
      input: {name: 'deploy'},
    },
    {type: 'tool.finished', callId: 'c2', ok: true, summary: ''},
    {type: 'turn.steered', text: 'No, use the blue-green script', at: 1},
    {type: 'turn.finished', status: 'completed'} as Partial<CoreEvent>,
  ]);

  // A turn that failed says nothing about the skill.
  turn([
    {type: 'turn.started', text: 'Deploy again'},
    {
      type: 'tool.started',
      callId: 'c3',
      tool: LOAD_SKILL,
      input: {name: 'deploy'},
    },
    {type: 'tool.finished', callId: 'c3', ok: true, summary: ''},
    {type: 'turn.finished', status: 'failed'} as Partial<CoreEvent>,
  ]);

  await new Promise(r => setTimeout(r, 50));
  const runs = await store.runs('deploy');
  assert.deepEqual(
    runs.map(r => [r.outcome, r.version, r.steer]),
    [
      ['used', 1, undefined],
      ['corrected', 1, 'No, use the blue-green script'],
    ],
  );

  assert.deepEqual(
    (await store.evals('deploy')).map(e => e.task),
    ['Deploy to staging', 'Deploy to prod'],
  );
});

test('the watch records a use under the name the skill is listed by, when the agent left off its namespace', async () => {
  const {store} = setup();
  const watch = new SkillWatch({storeFor: () => store});
  const base = {threadId: 't1', turnId: 'u1'} as const;

  for (const e of [
    {type: 'turn.started', text: 'Open a PR'},
    {
      type: 'tool.started',
      callId: 'c1',
      tool: LOAD_SKILL,
      input: {name: 'create-pr'},
    },
    {
      type: 'tool.finished',
      callId: 'c1',
      ok: true,
      summary: 'Loaded skill n8n:create-pr',
    },
    {type: 'turn.finished', status: 'completed'},
  ] as Partial<CoreEvent>[])
    watch.onEvent('t1', {...base, ...e} as CoreEvent);

  await new Promise(r => setTimeout(r, 50));
  assert.equal((await store.runs('n8n:create-pr')).length, 1);
  assert.deepEqual(await store.runs('create-pr'), []);
});

test('secrets stay out of runs and evals', async () => {
  const {store} = setup();
  const run = {at: 1, threadId: 't1', outcome: 'corrected' as const};
  const steer = 'sk-saved-secret-value';
  await store.logRun('deploy', {...run, version: 1, steer});
  await store.addEval('deploy', {...run, task: 'Deploy', steer});
  await store.addEval('deploy', {...run, task: steer});
  assert.deepEqual(await store.runs('deploy'), [{...run, version: 1}]);
  assert.deepEqual(await store.evals('deploy'), []);
});

test('a damaged eval log keeps valid cases and repairs a torn tail on the next write', async () => {
  const {store} = setup();
  const item = {
    threadId: 't1',
    outcome: 'used' as const,
    task: 'Deploy',
    at: 1,
  };

  await store.addEval('deploy', item);
  const path = join(store.dir, '.meta', 'deploy', 'evals.jsonl');
  const later = {...item, at: 2};
  writeFileSync(
    path,
    `${JSON.stringify(item)}\n{broken\n${JSON.stringify(later)}\n{"at":`,
  );

  assert.deepEqual(await store.evals('deploy'), [item, later]);
  const newest = {...item, at: 3};
  await store.addEval('deploy', newest);
  assert.deepEqual(
    readFileSync(path, 'utf8')
      .trim()
      .split('\n')
      .map(s => JSON.parse(s)),
    [item, later, newest],
  );
});

test('the daily pass leaves interrupted skills alone and retires what nobody uses', async () => {
  const {store} = setup();
  const now = Date.now();
  await store.writeSkill(
    'deploy',
    {description: 'Deploys.', body: 'v1'},
    thread,
  );

  await store.writeSkill(
    'deploy',
    {description: 'Deploys.', body: 'v2'},
    thread,
  );

  for (let i = 0; i < 4; i++)
    await store.logRun('deploy', {
      at: now - 1000,
      threadId: `a${i}`,
      version: 1,
      outcome: 'used',
    });
  for (let i = 0; i < 5; i++)
    await store.logRun('deploy', {
      at: now,
      threadId: `b${i}`,
      version: 2,
      outcome: i ? 'corrected' : 'used',
    });

  await store.writeSkill('old', {description: 'Old.', body: 'Old.'}, thread);

  const result = await skillPass({
    store,
    model: {} as never,
    runId: 'test',
    countOnly: true,
    now: now + 1000,
  });

  assert.deepEqual(result.log, []);
  assert.equal(await store.version('deploy'), 2);

  const later = await skillPass({
    store,
    model: {} as never,
    runId: 'later',
    countOnly: true,
    now: now + 61 * DAY,
  });

  assert.ok(later.log.includes('retired old'));
  assert.ok(!(await store.names()).includes('old'));
});

test('SkillStores migrates legacy project:<id> learned skill folders into workspace:<id> on access', async () => {
  const {stores} = setup();
  const wsId = 'ws-legacy-1';
  const legacyKey = `project:${wsId}`;
  const legacySlug = legacyKey.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 60);
  const legacyHash = createHash('sha256')
    .update(legacyKey)
    .digest('hex')
    .slice(0, 8);

  const legacyDir = join(stores.root, `${legacySlug}-${legacyHash}`);
  const legacySkillDir = join(legacyDir, 'deploy-check');
  mkdirSync(legacySkillDir, {recursive: true});
  writeFileSync(
    join(legacySkillDir, 'SKILL.md'),
    '---\nname: deploy-check\ndescription: Legacy learned skill.\n---\nRun deploy check.\n',
  );

  const migrated = stores.for({kind: 'workspace', workspaceId: wsId});
  assert.deepEqual(await migrated.names(), ['deploy-check']);
  assert.equal(existsSync(legacyDir), false);
});

test('SkillStores moves conflicting legacy skills to backup so deleting a workspace skill never resurrects them', async () => {
  const {stores} = setup();
  const wsId = 'ws-legacy-conflict';
  const scope = {kind: 'workspace' as const, workspaceId: wsId};

  // Create the workspace skill first.
  const store = stores.for(scope);
  await store.writeSkill(
    'deploy-check',
    {description: 'New workspace skill.', body: 'Run new deploy check.'},
    thread,
  );

  // Seed a conflicting legacy project:<id> folder with the same skill name.
  const legacyKey = `project:${wsId}`;
  const legacySlug = legacyKey.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 60);
  const legacyHash = createHash('sha256')
    .update(legacyKey)
    .digest('hex')
    .slice(0, 8);

  const legacyDir = join(stores.root, `${legacySlug}-${legacyHash}`);
  const legacySkillDir = join(legacyDir, 'deploy-check');
  mkdirSync(legacySkillDir, {recursive: true});
  writeFileSync(
    join(legacySkillDir, 'SKILL.md'),
    '---\nname: deploy-check\ndescription: Stale legacy skill.\n---\nRun old check.\n',
  );

  // Re-accessing the workspace keeps the workspace version and evacuates legacyDir to .legacy-conflicts.
  const migrated = stores.for(scope);
  assert.equal(existsSync(legacyDir), false);
  assert.equal(existsSync(join(stores.root, '.legacy-conflicts')), true);
  assert.match(
    readFileSync(join(migrated.dir, 'deploy-check', 'SKILL.md'), 'utf8'),
    /New workspace skill/,
  );

  // Deleting the workspace skill and looking up again must not resurrect the old legacy skill.
  await migrated.remove('deploy-check', thread);
  const afterDelete = stores.for(scope);
  assert.deepEqual(await afterDelete.names(), []);
});
