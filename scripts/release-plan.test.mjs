import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

import {parse} from 'yaml';

import {
  checkReleaseRange,
  git,
  prepare,
  readRelease,
  releaseAt,
  setBuildVersion,
} from './prepare-release.mjs';
import {legacyRepository, repository} from './release-github.mjs';
import {
  originalBuild,
  planRelease,
  readPlan,
  requireCI,
  requireCurrentRelease,
} from './release-plan.mjs';
import {history} from './release-version.mjs';

function repo(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'werk-release-'));
  t.after(() => rmSync(cwd, {recursive: true, force: true}));
  const run = (...args) => git(cwd, ...args).trim();
  run('init', '-q', '--initial-branch=main');
  run('config', 'user.email', 'release-test@example.com');
  run('config', 'user.name', 'Test');

  const commit = (message = 'test') => {
    run('add', '.');
    run(
      '-c',
      'core.hooksPath=/dev/null',
      'commit',
      '--no-gpg-sign',
      '-qm',
      message,
    );

    const sha = run('rev-parse', 'HEAD');
    run('update-ref', 'refs/remotes/origin/main', sha);

    return sha;
  };

  const desktop = join(cwd, 'apps/desktop');
  mkdirSync(desktop, {recursive: true});
  const pkg = join(desktop, 'package.json');
  const notes = join(desktop, 'CHANGELOG.md');
  writeFileSync(pkg, JSON.stringify({name: 'desktop', version: '0.1.92'}));
  const base = commit();

  return {cwd, pkg, notes, run, commit, base};
}

function githubFixture(sha, cwd, previous) {
  const run = {
    head_repository: {full_name: repository},
    head_branch: 'main',
    head_sha: sha,
    event: 'push',
    status: 'completed',
    conclusion: 'success',
    run_attempt: 1,
  };

  const jobs = [
    'check',
    'test-host',
    'test-workspaces',
    'macos-tests',
    'linux-appimage',
    'linux-sandbox',
    'workflow-lint',
    'cli-package',
    'postgres',
    'drafts',
    'plan',
    'mac',
    'linux',
    'verify',
  ].map(name => ({name, conclusion: 'success'}));

  const ci = {...run, path: '.github/workflows/boxy-ci.yml', id: 42};
  const build = {
    ...run,
    event: 'workflow_dispatch',
    path: '.github/workflows/release.yml',
    id: 7,
  };

  const api = {
    get: async path => {
      if (path === '') return {permissions: {push: true}};
      if (path.startsWith('/actions/workflows/boxy-ci.yml/runs?'))
        return {workflow_runs: [ci]};
      if (path === '/actions/runs/7') return build;
      if (path === '/git/ref/heads/main') return {object: {sha}};
      if (
        path === '/commits?sha=main&path=apps/desktop/release.json&per_page=1'
      )
        return [];
      if (path === '/contents/apps/desktop/release.json?ref=main')
        return {
          content: readFileSync(
            join(cwd, 'apps/desktop/release.json'),
            'base64',
          ),
          encoding: 'base64',
        };
      assert.fail(path);
    },
    all: async path => {
      if (path === '/releases')
        return [{tag_name: 'v0.1.93', id: 23, target_commitish: previous}];
      if (path === '/tags') return [];
      assert(path.includes('/jobs?'));

      return jobs;
    },
  };

  return {api, ci, build, jobs};
}

function dispatch(cwd, sha, operation = 'release') {
  return {
    GITHUB_REPOSITORY: repository,
    GITHUB_REF: 'refs/heads/main',
    GITHUB_RUN_ATTEMPT: '1',
    GITHUB_RUN_ID: '7',
    GITHUB_SHA: sha,
    GITHUB_EVENT_NAME: 'workflow_dispatch',
    OPERATION: operation,
    DRAFT_TAGS: '[]',
    RUNNER_TEMP: join(cwd, '.git'),
  };
}

const nightly = (cwd, sha) => ({
  ...dispatch(cwd, sha),
  GITHUB_EVENT_NAME: 'schedule',
  OPERATION: '',
  NIGHTLY_ENABLED: 'true',
});

const resume = (env, operation = 'publish') => ({
  ...env,
  GITHUB_EVENT_NAME: 'workflow_dispatch',
  OPERATION: operation,
  GITHUB_RUN_ID: '8',
  BUILD_RUN: env.GITHUB_RUN_ID,
});

function artifact(env, plan) {
  return {
    ...env,
    PLAN_HASH: plan.hash,
    SOURCE: plan.source,
    BUILD_RUN: plan.build,
    CI_RUN: String(plan.ci),
    TARGET: plan.target,
    VERSION: plan.version,
  };
}

async function proposal() {
  return {
    state: await history(githubFixture().api),
    bump: 'patch',
    target: 'desktop',
    notes: '- Faster startup.',
  };
}

test('prepare is previewable and commits a release-only change with reviewed notes', async t => {
  const {cwd, base, run, notes, commit} = repo(t);
  const input = await proposal();
  assert.match(prepare(cwd, {...input, dryRun: true}), /0.1.92 -> 0.1.94/);
  assert.equal(run('status', '--porcelain'), '');
  assert.throws(() => prepare(cwd, {...input, notes: ' '}), /nonempty/);
  prepare(cwd, input);
  assert.throws(() => prepare(cwd, input), /restore/);
  const sha = commit();
  const release = releaseAt(cwd, sha);
  assert.deepEqual(release, {
    version: '0.1.94',
    previous: input.state.previous,
    base,
    target: 'desktop',
    notes: input.notes,
  });

  prepare(cwd, {...input, notes: '- Test the second version.'});
  const next = commit();
  assert.equal(releaseAt(cwd, next).version, '0.1.95');
  assert(
    readFileSync(notes, 'utf8').endsWith('## v0.1.94\n\n- Faster startup.\n'),
  );

  assert.throws(() => releaseAt(cwd, sha), /superseded/);
});

test('CI rejects stale base, unrelated changes, package mutations and edited release history', async t => {
  const input = await proposal();

  for (const change of [
    'stale',
    'unrelated',
    'package',
    'notes',
    'unreviewed',
  ]) {
    const {cwd, base, pkg, notes, commit} = repo(t);

    if (change === 'unreviewed') {
      writeFileSync(pkg, '{"version":"1.0.0"}');
    } else {
      prepare(cwd, input);

      if (change === 'stale') {
        const path = join(cwd, 'apps/desktop/release.json');
        writeFileSync(
          path,
          readFileSync(path, 'utf8').replace(base, '0'.repeat(40)),
        );
      }

      if (change === 'unrelated') writeFileSync(join(cwd, 'other'), 'content');
      if (change === 'package')
        writeFileSync(pkg, '{"name":"oops","version":"0.1.94"}');
      if (change === 'notes')
        writeFileSync(notes, '## v0.1.1\n\nWrong version.\n');
    }

    const sha = commit();
    assert.throws(
      () => readRelease(cwd, sha, base),
      /release files|Stale|package version|changelog/,
    );
  }
});

test('ordinary commits are not release proposals', t => {
  const {cwd, base, commit} = repo(t);
  writeFileSync(join(cwd, 'README.md'), 'hello');
  assert.equal(readRelease(cwd, commit(), base), null);
});

test('CI checks the same manifest commit as prepared, even behind a synthetic merge', async t => {
  for (const split of ['none', 'missing-notes', 'fixup']) {
    const {cwd, base, run, notes, commit} = repo(t);
    prepare(cwd, await proposal());
    const text = readFileSync(notes, 'utf8');
    if (split === 'missing-notes') rmSync(notes);
    if (split === 'fixup')
      writeFileSync(notes, text.replace('Faster', 'Fater'));
    let head = commit();

    if (split !== 'none') {
      writeFileSync(notes, text);
      head = commit('fix changelog');
    }

    const merge = run(
      'commit-tree',
      run('rev-parse', 'HEAD^{tree}'),
      '-p',
      base,
      '-p',
      head,
      '-m',
      'Test merge',
    );

    for (const sha of [head, merge]) {
      assert(readRelease(cwd, sha, base), 'The combined diff is valid');
      const check = () => checkReleaseRange(cwd, sha, base, head);
      if (split === 'none') assert.doesNotThrow(check);
      else assert.throws(check, /release files|one commit/);
    }
  }
});

test('the first native release includes upgrade instructions and retires stale approvals', async t => {
  const {cwd, commit} = repo(t);
  const input = await proposal();
  input.state.previous.repository = legacyRepository;
  prepare(cwd, {...input, notes: 'One\r\nTwo'});
  const sha = commit();
  const {notes} = releaseAt(cwd, sha);
  assert.match(notes, /^One\nTwo\n/);
  assert.match(notes, /npm uninstall -g @n8n-loop\/cli/);
  assert.match(notes, /werk-cli-0\.1\.94\.tgz/);
  const {api} = githubFixture(sha, cwd);
  await requireCurrentRelease(api, cwd);
  api.get = async () => ({encoding: 'base64', content: 'e30='});
  await assert.rejects(requireCurrentRelease(api, cwd), /proposal on main/);
});

test('CI must be a green main push with all required jobs for the selected SHA', async () => {
  const sha = 'a'.repeat(40);
  const {api, jobs} = githubFixture(sha);
  assert.equal(await requireCI(api, sha), 42);

  for (const patch of [
    {conclusion: 'failure'},
    {head_branch: 'other'},
    {event: 'pull_request'},
    {head_sha: 'b'.repeat(40)},
    {head_repository: {full_name: 'other/werk'}},
    {status: 'queued'},
  ]) {
    const {api, ci} = githubFixture(sha);
    Object.assign(ci, patch);
    await assert.rejects(requireCI(api, sha, 1));
  }

  jobs[0].conclusion = 'skipped';
  await assert.rejects(requireCI(api, sha), /unsuccessful/);
  jobs.shift();
  await assert.rejects(requireCI(api, sha), /Missing/);

  // The disabled upstream ci.yml must be rejected even if returned by the API.
  const disabledUpstream = githubFixture(sha);
  disabledUpstream.ci.path = '.github/workflows/ci.yml';
  await assert.rejects(requireCI(disabledUpstream.api, sha), /boxy-ci\.yml/);
});

test('requireCI selects legacy six-job requirements for commits before the CI split', async t => {
  const checkout = repo(t);
  const wf = join(checkout.cwd, '.github/workflows/boxy-ci.yml');
  mkdirSync(join(checkout.cwd, '.github/workflows'), {recursive: true});
  writeFileSync(
    wf,
    'jobs:\n  check: {}\n  linux-appimage: {}\n  linux-sandbox: {}\n  workflow-lint: {}\n  cli-package: {}\n  postgres: {}\n',
  );

  const legacySha = checkout.commit('legacy ci');
  const {api, jobs} = githubFixture(legacySha);

  for (const name of ['test-host', 'test-workspaces', 'macos-tests']) {
    const idx = jobs.findIndex(j => j.name === name);
    if (idx >= 0) jobs.splice(idx, 1);
  }

  assert.equal(await requireCI(api, legacySha, 1, checkout.cwd), 42);
  // Without the split jobs on a newer workflow commit, requireCI rejects.
  writeFileSync(
    wf,
    'jobs:\n  check: {}\n  test-host: {}\n  test-workspaces: {}\n  macos-tests: {}\n  linux-appimage: {}\n  linux-sandbox: {}\n  workflow-lint: {}\n  cli-package: {}\n  postgres: {}\n',
  );

  const splitSha = checkout.commit('split ci');
  const splitFixture = githubFixture(splitSha);
  splitFixture.jobs.splice(
    splitFixture.jobs.findIndex(j => j.name === 'test-host'),
    1,
  );

  await assert.rejects(
    requireCI(splitFixture.api, splitSha, 1, checkout.cwd),
    /Missing/,
  );
});

test('recovery only accepts original completed builds from the release workflow', async () => {
  const sha = 'a'.repeat(40);
  const {api, jobs} = githubFixture(sha);
  assert.equal((await originalBuild(api, '7')).head_sha, sha);
  jobs.pop();
  await assert.rejects(originalBuild(api, '7'), /verify/);
  await assert.rejects(originalBuild(api, '7/foo'), /build run ID/);

  for (const patch of [
    {run_attempt: 2},
    {path: '.github/workflows/boxy-ci.yml'},
    {event: 'push'},
    {status: 'in_progress'},
  ]) {
    const {api, build} = githubFixture(sha);
    Object.assign(build, patch);
    await assert.rejects(originalBuild(api, '7'));
  }
});

test('prepared builds remain drafts and promotion references the original plan', async t => {
  const {cwd, commit} = repo(t);
  prepare(cwd, await proposal());
  const sha = commit();
  const {api} = githubFixture(sha, cwd);
  const env = dispatch(cwd, sha, 'prepared');
  const plan = await planRelease(api, env, cwd);
  const expected = {
    build: '7',
    version: '0.1.94',
    ci: 42,
    source: sha,
    target: 'desktop',
  };

  assert.match(plan.hash, /^[a-f0-9]{64}$/);
  assert.deepEqual(plan, {
    ...expected,
    operation: 'build',
    autopublish: false,
    hash: plan.hash,
  });

  for (const operation of ['publish', 'recover']) {
    assert.deepEqual(await planRelease(api, resume(env, operation), cwd), {
      ...plan,
      operation,
    });
  }

  assert.deepEqual(await planRelease(api, dispatch(cwd, sha, 'cloud'), cwd), {
    ...expected,
    operation: 'cloud',
    target: 'cloud',
  });

  assert.deepEqual(
    await planRelease(api, dispatch(cwd, sha, 'rehearse'), cwd),
    {
      ...expected,
      operation: 'rehearse',
    },
  );

  for (const patch of [
    {GITHUB_RUN_ATTEMPT: '2'},
    {GITHUB_REF: 'refs/heads/dev'},
    {GITHUB_REPOSITORY: 'fork/werk'},
    {GITHUB_EVENT_NAME: 'push'},
    {OPERATION: 'nightly'},
    {OPERATION: 'build'},
    {BUILD_RUN: ''},
  ]) {
    await assert.rejects(planRelease(api, {...resume(env), ...patch}, cwd));
  }
});

test('combined promotion requires opt-in and green CI on the build and the current workflow', async t => {
  const {cwd, commit} = repo(t);
  prepare(cwd, {...(await proposal()), target: 'all'});
  const source = commit();
  const original = githubFixture(source, cwd);
  const prepared = await planRelease(
    original.api,
    dispatch(cwd, source, 'prepared'),
    cwd,
  );

  assert.equal(prepared.target, 'all');
  assert.equal(prepared.autopublish, false);
  writeFileSync(join(cwd, 'README.md'), 'Unrelated change');
  const main = commit();
  const current = githubFixture(main, cwd);
  current.ci.id = 45;
  const api = {
    ...original.api,
    get: path =>
      path.includes(main) || path === '/git/ref/heads/main'
        ? current.api.get(path)
        : original.api.get(path),
  };

  const env = resume(dispatch(cwd, main));

  await assert.rejects(planRelease(api, env, cwd), /WERK_COMBINED_RELEASES/);
  env.COMBINED_ENABLED = 'true';
  const plan = await planRelease(api, env, cwd);
  assert.equal(plan.source, source);
  assert.equal(plan.ci, 42);
  current.ci.conclusion = 'failure';
  await assert.rejects(planRelease(api, env, cwd), /CI did not succeed/);
});

test('only the schedule and an explicit dispatch can run the release workflow', () => {
  const workflow = parse(
    readFileSync(
      new URL('../.github/workflows/release.yml', import.meta.url),
      'utf8',
    ),
  );

  assert.deepEqual(Object.keys(workflow.on).sort(), [
    'schedule',
    'workflow_dispatch',
  ]);

  assert.deepEqual(workflow.on.schedule, [
    {cron: '17 3 * * *', timezone: 'Europe/Berlin'},
  ]);

  assert.equal(
    workflow.on.workflow_dispatch.inputs.operation.default,
    'rehearse',
  );

  assert(
    workflow.on.workflow_dispatch.inputs.operation.options.includes('release'),
  );

  assert.equal(workflow.concurrency['cancel-in-progress'], false);
  assert.equal(workflow.jobs.drafts.environment, 'release-draft');
  assert.deepEqual(workflow.jobs.drafts.permissions, {contents: 'write'});
  assert.equal(workflow.jobs.draft.permissions.contents, 'write');
  assert.equal(workflow.jobs.publish.permissions.contents, 'write');
  assert.equal(workflow.jobs.drafts.steps.length, 1);
  assert.match(workflow.jobs.drafts.steps[0].run, /--paginate/);
  assert.equal(workflow.jobs.plan.needs, 'drafts');
  assert.equal(workflow.jobs.plan.permissions.contents, 'read');
  assert.match(
    workflow.jobs.publish.environment,
    /'schedule' && 'release-nightly' \|\| 'release'/,
  );

  assert.match(workflow.jobs.publish.if, /autopublish == 'true'/);
  assert.match(workflow.jobs.cloud.if, /target == 'all'/);
  assert.match(workflow.jobs.cloud.if, /autopublish == 'true'/);
  assert.match(workflow.jobs.publish.if, /needs\.cloud\.result == 'success'/);
  assert.match(
    workflow.jobs.publish.if,
    /needs\.plan\.outputs\.target == 'desktop'/,
  );

  assert.match(
    workflow.jobs.drafts.if,
    /github\.repository == 'bernajaber\/boxy'/,
  );

  assert.match(
    workflow.jobs.drafts.if,
    /vars\.WERK_NIGHTLY_RELEASES == 'true'/,
  );

  assert.match(
    workflow.jobs.plan.if,
    /github\.repository == 'bernajaber\/boxy'/,
  );

  assert.equal(workflow.jobs.mac['runs-on'], 'macos-26');

  for (const [name, job] of Object.entries(workflow.jobs)) {
    if (job['runs-on']) {
      assert.doesNotMatch(
        String(job['runs-on']),
        /blacksmith/i,
        `${name} must use a standard GitHub runner`,
      );
    }
  }

  const delivery = parse(
    readFileSync(
      new URL('../.github/workflows/release-delivery.yml', import.meta.url),
      'utf8',
    ),
  );

  assert.match(
    delivery.jobs.downloads.if,
    /github\.repository == 'bernajaber\/boxy'/,
  );

  assert.doesNotMatch(delivery.jobs.downloads.if, /n8n-io\/werk/);

  // Independently evaluate the actual workflow if-expressions across key guard cases.
  const evalExpr = (expr, ctx) => {
    const jsExpr = expr
      .replace(/\s+/g, ' ')
      .replace(/\bneeds\.([A-Za-z0-9_-]+)/g, "needs['$1']");

    const fn = new Function(
      'github',
      'vars',
      'inputs',
      'needs',
      'always',
      'cancelled',
      `return Boolean(${jsExpr});`,
    );

    return fn(
      ctx.github ?? {},
      ctx.vars ?? {},
      ctx.inputs ?? {},
      ctx.needs ?? {},
      () => true,
      () => Boolean(ctx.cancelled),
    );
  };

  const mainBoxy = {
    repository: 'bernajaber/boxy',
    ref: 'refs/heads/main',
    event_name: 'workflow_dispatch',
  };

  // Wrong repository or wrong ref never runs drafts, plan, or delivery downloads.
  for (const badGithub of [
    {...mainBoxy, repository: 'n8n-io/werk'},
    {...mainBoxy, ref: 'refs/heads/feature'},
  ]) {
    const ctx = {
      github: badGithub,
      inputs: {operation: 'release'},
      needs: {drafts: {result: 'skipped'}},
    };

    assert.equal(evalExpr(workflow.jobs.drafts.if, ctx), false);
    assert.equal(evalExpr(workflow.jobs.plan.if, ctx), false);
    assert.equal(evalExpr(delivery.jobs.downloads.if, ctx), false);
  }

  // Disabled nightly schedule skips drafts; enabled nightly runs drafts.
  assert.equal(
    evalExpr(workflow.jobs.drafts.if, {
      github: {...mainBoxy, event_name: 'schedule'},
      vars: {WERK_NIGHTLY_RELEASES: ''},
      inputs: {},
    }),
    false,
  );

  assert.equal(
    evalExpr(workflow.jobs.drafts.if, {
      github: {...mainBoxy, event_name: 'schedule'},
      vars: {WERK_NIGHTLY_RELEASES: 'true'},
      inputs: {},
    }),
    true,
  );

  // Desktop release with cloud skipped still publishes without requiring Cloud Run.
  const desktopBuild = {
    github: mainBoxy,
    inputs: {operation: 'release'},
    needs: {
      plan: {
        result: 'success',
        outputs: {
          operation: 'build',
          target: 'desktop',
          autopublish: 'true',
        },
      },
      draft: {result: 'success', outputs: {live: 'false'}},
      'cloud-build': {result: 'skipped'},
      cloud: {result: 'skipped'},
    },
  };

  assert.equal(evalExpr(workflow.jobs['cloud-build'].if, desktopBuild), false);
  assert.equal(evalExpr(workflow.jobs.cloud.if, desktopBuild), false);
  assert.equal(evalExpr(workflow.jobs.publish.if, desktopBuild), true);

  // Rehearsal runs mac/linux/windows/cli and skips draft/cloud/publish.
  const rehearse = {
    github: mainBoxy,
    inputs: {operation: 'rehearse'},
    needs: {
      drafts: {result: 'skipped'},
      plan: {
        result: 'success',
        outputs: {
          operation: 'rehearse',
          target: 'desktop',
          autopublish: 'false',
        },
      },
      verify: {result: 'success'},
      draft: {result: 'skipped', outputs: {live: 'false'}},
      'cloud-build': {result: 'skipped'},
      cloud: {result: 'skipped'},
    },
  };

  assert.equal(evalExpr(workflow.jobs.drafts.if, rehearse), false);
  assert.equal(evalExpr(workflow.jobs.plan.if, rehearse), true);
  assert.equal(evalExpr(workflow.jobs.mac.if, rehearse), true);
  assert.equal(evalExpr(workflow.jobs.draft.if, rehearse), false);
  assert.equal(evalExpr(workflow.jobs['cloud-build'].if, rehearse), false);
  assert.equal(evalExpr(workflow.jobs.publish.if, rehearse), false);
});

test('a skipped drafts job does not skip the rest of the release workflow', () => {
  const {jobs} = parse(
    readFileSync(
      new URL('../.github/workflows/release.yml', import.meta.url),
      'utf8',
    ),
  );

  // GitHub adds success() to a condition without a status check, and that
  // counts every earlier job, not only the ones in needs.
  for (const [name, job] of Object.entries(jobs))
    if (job.needs)
      assert.match(job.if ?? '', /always\(\)|!cancelled\(\)/, name);

  for (const name of ['mac', 'linux'])
    assert.match(jobs[name].if, /needs\.plan\.result == 'success'/);

  for (const name of ['plan', 'mac', 'linux'])
    assert(jobs.verify.if.includes(`needs.${name}.result == 'success'`));
});

function nativeRepo(t) {
  const project = repo(t);
  project.run('tag', 'v0.1.93', project.base);

  return project;
}

test('the immutable migration tag uses its source-equivalent commit after the docs rewrite', async t => {
  const {cwd, base, run, commit} = repo(t);
  const app = join(cwd, 'apps/desktop/app.ts');
  writeFileSync(app, 'bridge');
  mkdirSync(join(cwd, 'docs'));
  writeFileSync(join(cwd, 'docs/old.md'), 'removed');
  const tagSource = commit('switch updater feed');
  run('tag', 'v0.1.95', tagSource);
  run('checkout', '-q', '--detach', base);
  writeFileSync(app, 'bridge');
  writeFileSync(join(cwd, 'README.md'), 'updated screenshot');
  commit('switch updater feed');
  writeFileSync(app, 'next');
  const head = commit('app change\n\nFollow up on switch updater feed.');
  const {api} = githubFixture(head, cwd);
  const release = {
    tag_name: 'v0.1.95',
    id: 491156334,
    immutable: true,
    target_commitish: 'main',
  };

  const tag = {name: release.tag_name, commit: {sha: tagSource}};
  const lookup = {
    ...api,
    all: path => {
      if (path === '/releases') return [release];
      if (path === '/tags') return [tag];

      return api.all(path);
    },
  };

  const env = nightly(cwd, head);
  const plan = await planRelease(lookup, env, cwd);
  assert.equal(plan.version, '0.1.96');
  const {notes} = readPlan(artifact(env, plan));
  assert(notes.includes(head));
  assert.match(notes, /app change/);
  assert.doesNotMatch(notes, /switch updater feed/);
  assert.doesNotMatch(notes, /All changes since|\/compare\//);
  tag.commit.sha = head;
  await assert.rejects(planRelease(lookup, env, cwd), /tag does not match/);
  tag.commit.sha = tagSource;
  release.immutable = false;
  await assert.rejects(planRelease(lookup, env, cwd), /tag has moved/);
  release.immutable = true;
  writeFileSync(app, 'another change');
  const repeated = commit('switch updater feed');
  await assert.rejects(
    planRelease(lookup, nightly(cwd, repeated), cwd),
    /ambiguous bridge/,
  );

  run('checkout', '-q', '--detach', base);
  writeFileSync(app, 'different build');
  const unrelated = commit('switch updater feed');
  await assert.rejects(
    planRelease(lookup, nightly(cwd, unrelated), cwd),
    /bridge source differs/,
  );
});

test('a draft hidden from the read-only planner blocks signing in every release mode', async t => {
  const {cwd, base, commit} = nativeRepo(t);
  writeFileSync(join(cwd, 'apps/desktop/new.ts'), 'feature');
  const sha = commit();
  const {api} = githubFixture(sha, cwd, base);

  for (const env of [dispatch(cwd, sha), nightly(cwd, sha)]) {
    await assert.rejects(
      planRelease(api, {...env, DRAFT_TAGS: '["v0.1.94"]'}, cwd),
      /already exists/,
    );

    for (const bad of ['', undefined, 'null', '{}', '[1]']) {
      await assert.rejects(
        planRelease(api, {...env, DRAFT_TAGS: bad}, cwd),
        /draft version list/i,
      );
    }
  }

  prepare(cwd, await proposal());
  const env = dispatch(cwd, commit(), 'prepared');
  await assert.rejects(
    planRelease(api, {...env, DRAFT_TAGS: '["v0.1.95"]'}, cwd),
    /already exists/,
  );
});

test('on demand uses a patch above the published version and stamps only the build checkout', async t => {
  const {cwd, pkg, base, run, commit} = nativeRepo(t);
  writeFileSync(join(cwd, 'apps/desktop/update.ts'), 'new');
  const sha = commit('fix: improve updates @owner <img> ![image](example)');
  const {api, ci} = githubFixture(sha, cwd, base);
  const env = dispatch(cwd, sha);
  ci.conclusion = 'failure';
  await assert.rejects(planRelease(api, env, cwd), /CI did not succeed/);
  ci.conclusion = 'success';
  const moved = {
    ...api,
    get: path =>
      path === '/git/ref/heads/main'
        ? {object: {sha: 'b'.repeat(40)}}
        : api.get(path),
  };

  await assert.rejects(planRelease(moved, env, cwd), /Stale dispatch/);
  const plan = await planRelease(api, env, cwd);
  assert.equal(plan.operation, 'build');
  assert.equal(plan.autopublish, true);
  assert.equal(plan.source, sha);
  assert.equal(plan.version, '0.1.94');
  assert.equal(plan.target, 'desktop');
  const build = artifact(env, plan);
  const release = readPlan(build);
  assert.match(release.notes, /improve updates/);
  assert(release.notes.includes(sha));
  assert.doesNotMatch(release.notes, /@owner|<img>|!\[image\]/);
  assert.equal(run('status', '--porcelain'), '');
  assert.throws(() => readPlan({...build, BUILD_RUN: '8'}));
  assert.throws(() => readPlan({...build, SOURCE: base}));
  assert.throws(
    () => readPlan({...build, PLAN_HASH: '0'.repeat(64)}),
    /Wrong release plan/,
  );

  const file = join(env.RUNNER_TEMP, 'release-plan.json');
  const content = JSON.parse(readFileSync(file, 'utf8'));
  content.release.notes = 'different';
  writeFileSync(file, JSON.stringify(content));
  assert.throws(() => readPlan(build), /Wrong release plan/);

  assert.throws(() =>
    setBuildVersion(cwd, {...build, GITHUB_ACTIONS: 'false'}),
  );

  const runner = {...build, GITHUB_ACTIONS: 'true'};
  assert.throws(() => setBuildVersion(cwd, {...runner, SOURCE: base}));
  assert.throws(
    () => setBuildVersion(cwd, {...runner, VERSION: '0.1.91'}),
    /backwards/,
  );

  setBuildVersion(cwd, runner);
  assert.equal(JSON.parse(readFileSync(pkg, 'utf8')).version, plan.version);
  assert.equal(run('status', '--porcelain'), 'M apps/desktop/package.json');
});

test('nightlies are opt-in and the first native release always waits for promotion', async t => {
  const {cwd, base} = repo(t);

  for (const flag of ['', undefined, 'false']) {
    const result = await planRelease(
      {},
      {...nightly(cwd, base), NIGHTLY_ENABLED: flag},
      cwd,
    );

    assert.equal(result.operation, 'skip');
    assert.match(result.reason, /disabled/);
  }

  const {api: legacy} = githubFixture(base, cwd);
  const api = {
    ...legacy,
    all: path => (path === '/releases' ? [] : legacy.all(path)),
  };

  const skip = await planRelease(api, nightly(cwd, base), cwd, legacy);
  assert.equal(skip.operation, 'skip');
  assert.match(skip.reason, /first native/);
  const env = dispatch(cwd, base);
  const plan = await planRelease(api, env, cwd, legacy);
  assert.equal(plan.operation, 'build');
  assert.equal(plan.version, '0.1.94');
  assert.equal(plan.autopublish, false);
  assert.match(
    readPlan(artifact(env, plan)).notes,
    /npm uninstall -g @n8n-loop\/cli/,
  );

  assert.equal((await planRelease(api, resume(env), cwd)).operation, 'publish');
});

test('no duplicate release or nightly for changes limited to docs, server, CI and tests', async t => {
  const {cwd, base, commit} = nativeRepo(t);
  const {api} = githubFixture(base, cwd, base);

  for (const env of [dispatch(cwd, base), nightly(cwd, base)]) {
    const result = await planRelease(api, env, cwd);
    assert.equal(result.operation, 'skip');
    assert.match(result.reason, /already released/);
  }

  for (const dir of ['apps/desktop/test', 'apps/server', '.github/workflows'])
    mkdirSync(join(cwd, dir), {recursive: true});

  for (const path of [
    'README.md',
    'apps/desktop/README.md',
    'apps/desktop/test/x.ts',
    'apps/desktop/inline.test.ts',
    'apps/server/server.ts',
    '.github/workflows/boxy-ci.yml',
  ])
    writeFileSync(join(cwd, path), 'only non-product changes');

  const sha = commit();
  const {api: current} = githubFixture(sha, cwd, base);
  assert.equal(
    (await planRelease(current, nightly(cwd, sha), cwd)).operation,
    'skip',
  );

  assert.equal(
    (await planRelease(current, dispatch(cwd, sha), cwd)).operation,
    'build',
  );
});

test('combined opt-in ships cloud on automatic release and nightly runs including server-only changes', async t => {
  const {cwd, base, commit} = nativeRepo(t);
  mkdirSync(join(cwd, 'apps/server'), {recursive: true});
  writeFileSync(join(cwd, 'apps/server/server.ts'), 'cloud change');
  const sha = commit('feat(server): expose health metrics');
  const {api} = githubFixture(sha, cwd, base);

  const nightlyEnv = {...nightly(cwd, sha), COMBINED_ENABLED: 'true'};
  const nightlyPlan = await planRelease(api, nightlyEnv, cwd);
  assert.equal(nightlyPlan.operation, 'build');
  assert.equal(nightlyPlan.target, 'all');
  assert.equal(nightlyPlan.autopublish, true);
  const nightlyRelease = readPlan(artifact(nightlyEnv, nightlyPlan));
  assert.match(nightlyRelease.notes, /expose health metrics/);

  const dispatchEnv = {...dispatch(cwd, sha), COMBINED_ENABLED: 'true'};
  const dispatchPlan = await planRelease(api, dispatchEnv, cwd);
  assert.equal(dispatchPlan.operation, 'build');
  assert.equal(dispatchPlan.target, 'all');
  assert.equal(dispatchPlan.autopublish, true);

  await assert.rejects(
    planRelease(api, resume({...dispatchEnv, COMBINED_ENABLED: ''}), cwd),
    /WERK_COMBINED_RELEASES/,
  );

  const promoted = await planRelease(api, resume(dispatchEnv), cwd);
  assert.equal(promoted.operation, 'publish');
  assert.equal(promoted.target, 'all');
});

test('a nightly can ship a bundled skill at the latest green main ancestor and resume that exact build', async t => {
  const {cwd, base, commit} = nativeRepo(t);
  mkdirSync(join(cwd, 'packages/host/skills'), {recursive: true});
  writeFileSync(join(cwd, 'packages/host/skills/SKILL.md'), 'skill');
  const source = commit('fix: update bundled skill');
  writeFileSync(join(cwd, 'apps/desktop/change.ts'), 'pending');
  const head = commit('pending change');
  const original = githubFixture(source, cwd, base);
  original.build.event = 'schedule';
  original.build.head_sha = head;
  const current = githubFixture(head, cwd, base);
  current.ci.id = 43;
  current.ci.conclusion = 'failure';
  const api = {
    ...original.api,
    get: path => {
      if (path.includes('status=success') && path.endsWith('&page=1')) {
        return {workflow_runs: Array(100).fill({head_sha: 'a'.repeat(40)})};
      }

      if (path.includes(head) || path === '/git/ref/heads/main')
        return current.api.get(path);

      return original.api.get(path);
    },
  };

  const env = nightly(cwd, head);
  const plan = await planRelease(api, env, cwd);
  assert.equal(plan.source, source);
  assert.equal(plan.ci, 42);
  assert.equal(plan.autopublish, true);
  const release = readPlan(artifact(env, plan));
  assert.match(release.notes, /update bundled skill/);
  assert.doesNotMatch(release.notes, /pending change/);
  await assert.rejects(
    planRelease(api, dispatch(cwd, head), cwd),
    /CI did not succeed/,
  );

  current.ci.conclusion = 'success';

  for (const operation of ['recover', 'publish']) {
    assert.deepEqual(await planRelease(api, resume(env, operation), cwd), {
      ...plan,
      operation,
      autopublish: false,
    });
  }

  original.build.event = 'workflow_dispatch';
  await assert.rejects(planRelease(api, resume(env), cwd));
});

test('an outstanding reviewed version reserves the next release and supersedes older builds', async t => {
  const {cwd, base, commit} = nativeRepo(t);
  writeFileSync(join(cwd, 'apps/desktop/new.ts'), 'release');
  const source = commit();
  const {api} = githubFixture(source, cwd, base);
  const env = dispatch(cwd, source);
  await planRelease(api, env, cwd);
  prepare(cwd, await proposal());
  const head = commit();
  const dispatchEnv = dispatch(cwd, head);
  const skip = await planRelease(api, nightly(cwd, head), cwd);
  assert.equal(skip.operation, 'skip');
  assert.match(skip.reason, /pending/);
  await assert.rejects(planRelease(api, dispatchEnv, cwd), /pending/);
  await assert.rejects(
    planRelease(api, resume(dispatchEnv), cwd),
    /superseded/,
  );
});

test('nightlies fail closed on missing green builds, inconsistent CI or a reserved version', async t => {
  const {cwd, base, commit} = nativeRepo(t);
  mkdirSync(join(cwd, 'apps/cli'));
  writeFileSync(join(cwd, 'apps/cli/new.ts'), 'new');
  const sha = commit();
  const {api, jobs} = githubFixture(sha, cwd, base);
  const env = nightly(cwd, sha);
  const red = {...api, get: async () => ({workflow_runs: [{head_sha: base}]})};
  await assert.rejects(planRelease(red, env, cwd), /No successful/);

  for (const path of ['/tags', '/releases']) {
    const reserved = {
      ...api,
      all: async key => {
        const records = await api.all(key);
        if (path === key)
          records.push({name: 'v0.1.94', tag_name: 'v0.1.94', draft: true});

        return records;
      },
    };

    await assert.rejects(planRelease(reserved, env, cwd), /already exists/);
  }

  jobs[0].conclusion = 'skipped';
  await assert.rejects(planRelease(api, env, cwd), /unsuccessful/);
});
