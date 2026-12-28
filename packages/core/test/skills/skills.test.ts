import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import {homedir, tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

import {readRunSkills} from '../../src/skills/run-skills.ts';
import {
  frontmatter,
  listSkills,
  parseSkill,
  skillRoots,
} from '../../src/skills/skills.ts';

function writeSkill(root: string, folder: string, text: string) {
  mkdirSync(path.join(root, folder), {recursive: true});
  writeFileSync(path.join(root, folder, 'SKILL.md'), text);
}

test('default staged selection identifies invalid folders and refuses symlinks', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'staged-skills-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  mkdirSync(path.join(root, 'scripts'));
  await assert.rejects(readRunSkills(root), /scripts.*regular SKILL.md/);
  writeSkill(
    root,
    'scripts',
    '---\ndescription: Test scripts\n---\nRun tests.',
  );

  symlinkSync(
    path.join(root, 'scripts'),
    path.join(root, 'linked'),
    'junction',
  );

  await assert.rejects(readRunSkills(root), /linked is a symlink/);
  const selected = await readRunSkills(root, '[{"name":"scripts"}]');
  assert.equal(selected[0]?.scope, 'runner');
  rmSync(path.join(root, 'linked'));
  mkdirSync(path.join(root, '_shared'));
  await assert.rejects(
    readRunSkills(root),
    /Invalid staged skill folder name: _shared/,
  );
});

test('frontmatter reads plain, quoted, multi-line and block strings', () => {
  const text = [
    '---',
    "name: 'pdf-tools'",
    'title: "Say \\"hi\\""',
    'description: Fills PDF forms',
    '  and merges files.',
    'notes: >',
    '  Folded',
    '  text.',
    'steps: |',
    '  one',
    '  two',
    'metadata:',
    '  version: 1',
    '---',
    '# Body',
    'description: not frontmatter',
  ].join('\n');

  assert.deepEqual(frontmatter(text), {
    fields: {
      name: 'pdf-tools',
      title: 'Say "hi"',
      description: 'Fills PDF forms and merges files.',
      notes: 'Folded text.',
      steps: 'one\ntwo',
      metadata: 'version: 1',
    },
    body: '# Body\ndescription: not frontmatter',
  });

  assert.deepEqual(frontmatter('---\n---\nbody'), {fields: {}, body: 'body'});
  assert.equal(frontmatter('# No frontmatter'), null);
  assert.equal(frontmatter('---\nname: x\n---oops'), null);
});

test('a skill needs a description; its name defaults to its folder', () => {
  assert.deepEqual(
    parseSkill(
      '---\ndescription: Does a thing.\n---\n\n# Steps\n1. Go\n',
      'my-skill',
    ),
    {
      name: 'my-skill',
      description: 'Does a thing.',
      preview: '# Steps\n1. Go',
    },
  );

  const long = Array.from({length: 40}, (_, i) => `line ${i}`).join('\n');
  const {preview} = parseSkill(`---\ndescription: d\n---\n${long}`, 'x') as {
    preview: string;
  };

  assert.equal(preview.split('\n').length, 17);
  assert.ok(preview.endsWith('\n…'));
  assert.match(
    (parseSkill('---\nname: x\n---\n', 'x') as {error: string}).error,
    /no description/,
  );

  assert.match(
    (parseSkill('# Just markdown', 'x') as {error: string}).error,
    /frontmatter/,
  );
});

test('skills are listed per root, by name, once each, with broken ones as problems', async () => {
  const base = mkdtempSync(path.join(tmpdir(), 'loop-skills-'));
  const home = path.join(base, 'home');
  const project = path.join(base, 'project');
  process.env.N8N_LOOP_HOME = path.join(home, '.n8n-loop');

  writeSkill(
    path.join(home, '.agents', 'skills'),
    'zeta',
    '---\nname: zeta\ndescription: Last by name.\n---\n',
  );

  writeSkill(
    path.join(home, '.agents', 'skills'),
    'alpha',
    '---\nname: alpha\ndescription: First by name.\n---\n',
  );

  writeSkill(path.join(home, '.agents', 'skills'), 'broken', 'no frontmatter');
  mkdirSync(path.join(home, '.agents', 'skills', 'not-a-skill'));
  mkdirSync(path.join(project, '.agents', 'skills'), {recursive: true});
  symlinkSync(
    path.join(home, '.agents', 'skills', 'alpha'),
    path.join(project, '.agents', 'skills', 'alpha'),
  );

  writeSkill(
    path.join(project, '.agents', 'skills'),
    'deploy',
    '---\ndescription: Ships it.\n---\n',
  );

  // Only .agents/skills counts.
  writeSkill(
    path.join(home, '.n8n-loop', 'skills'),
    'loop-only',
    '---\ndescription: Ignored.\n---\n',
  );

  writeSkill(
    path.join(project, '.claude', 'skills'),
    'claude-only',
    '---\ndescription: Ignored.\n---\n',
  );

  const roots = skillRoots([project], home);
  assert.deepEqual(
    roots.map(r => r.label),
    ['~/.agents/skills', '.agents/skills'],
  );

  assert.deepEqual(
    skillRoots([project], null).map(r => r.scope),
    ['workspace'],
  );

  // When home skills are disabled, $HOME as a project folder still skips ~/.agents/skills.
  assert.deepEqual(skillRoots([homedir()], null), []);

  const view = await listSkills('p1', roots);
  assert.deepEqual(
    view.skills.map(s => [s.name, s.scope, s.location]),
    [
      ['alpha', 'global', '~/.agents/skills'],
      ['zeta', 'global', '~/.agents/skills'],
      ['deploy', 'workspace', '.agents/skills'],
    ],
  );

  assert.deepEqual(
    view.problems.map(p => path.basename(path.dirname(p.file))),
    ['broken'],
  );

  assert.equal(view.workspaceFolders.length, 1);

  // The home folder added as a project folder doesn't list its skills twice.
  assert.ok(skillRoots([home], home).every(r => r.scope === 'global'));
  const globalOnly = await listSkills(null, skillRoots([], home));
  assert.deepEqual(globalOnly.workspaceFolders, []);
  assert.equal(globalOnly.skills.length, 2);

  // The app's own skills come first, under the app's name.
  const app = path.join(home, 'app-skills');
  writeSkill(app, 'canvas', '---\ndescription: Draws.\n---\n');
  const withApp = skillRoots([project], home, app);
  assert.deepEqual(
    withApp.map(r => [r.scope, r.label]),
    [
      ['app', 'Boxy'],
      ['global', '~/.agents/skills'],
      ['workspace', '.agents/skills'],
    ],
  );

  const appView = await listSkills('p1', withApp);
  assert.deepEqual(
    appView.skills[0] && [appView.skills[0].name, appView.skills[0].scope],
    ['canvas', 'app'],
  );
});

test("the skills shipped with the app parse, so they're listed", async () => {
  const shipped = path.resolve(import.meta.dirname, '../../../host/skills');
  const view = await listSkills(null, [
    {dir: shipped, scope: 'app', label: 'Boxy'},
  ]);

  assert.deepEqual(view.problems, []);
  assert.deepEqual(view.skills.map(s => s.name).sort(), [
    'canvas',
    'mod-author',
    'prototype',
  ]);
});
