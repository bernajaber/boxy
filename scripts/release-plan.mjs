// Only trusted main runs can build releases. Manual recovery must reference
// the original run, never an operator-supplied commit or artifact URL.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {appendFileSync, existsSync, readFileSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';

import {
  checkNotes,
  git,
  manifest,
  packageAt,
  releaseAt,
} from './prepare-release.mjs';
import {selectCandidate} from './release-candidate.mjs';
import {
  ciWorkflow,
  github,
  legacyRepository,
  repository,
} from './release-github.mjs';
import {history, proposedVersion, versionOf} from './release-version.mjs';

const legacyCiJobs = [
  'check',
  'linux-appimage',
  'linux-sandbox',
  'workflow-lint',
  'cli-package',
  'postgres',
];

const ciJobs = [
  'check',
  'test-host',
  'test-workspaces',
  'macos-tests',
  'linux-appimage',
  'linux-sandbox',
  'workflow-lint',
  'cli-package',
  'postgres',
];

function workflowJobNames(raw) {
  const names = new Set();
  let inJobs = false;

  for (const line of raw.split(/\r?\n/)) {
    if (!inJobs) {
      if (/^jobs:\s*(?:#.*)?$/.test(line)) inJobs = true;
      continue;
    }

    if (/^\S/.test(line) && !line.startsWith('#')) break;
    const match = line.match(/^  ([A-Za-z0-9_-]+):/);
    if (match) names.add(match[1]);
  }

  return names;
}

function requiredCiJobs(cwd, source) {
  if (!cwd) return ciJobs;

  let raw;

  try {
    raw = git(cwd, 'show', `${source}:.github/workflows/${ciWorkflow}.yml`);
  } catch {
    return ciJobs;
  }

  const names = workflowJobNames(raw);

  return ['test-host', 'test-workspaces', 'macos-tests'].every(name =>
    names.has(name),
  )
    ? ciJobs
    : legacyCiJobs;
}

const number = /^[1-9]\d*$/;

function checkRun(run, workflow) {
  assert.equal(run.path, `.github/workflows/${workflow}.yml`);
  assert.equal(run.head_repository?.full_name, repository);
  assert.equal(run.head_branch, 'main');
  assert.match(run.head_sha, /^[a-f0-9]{40}$/);
}

async function checkJobs(api, run, required) {
  const jobs = await api.all(
    `/actions/runs/${run.id}/jobs?filter=latest`,
    'jobs',
  );

  for (const name of required) {
    const matches = jobs.filter(job => job.name === name);
    assert(
      matches.length === 1 && matches[0].conclusion === 'success',
      `Missing or unsuccessful job ${name} in run ${run.id}.`,
    );
  }
}

export async function requireCI(api, source, attempts = 180, cwd) {
  const runs = `/actions/workflows/${ciWorkflow}.yml/runs?branch=main&event=push&head_sha=${source}&per_page=1`;
  const required = requiredCiJobs(cwd, source);

  for (let i = 0; i < attempts; i++) {
    if (i) await sleep(10_000);
    const [run] = (await api.get(runs)).workflow_runs;
    if (!run) continue;
    checkRun(run, ciWorkflow);
    assert.equal(run.event, 'push');
    assert.equal(run.head_sha, source);
    if (run.status !== 'completed') continue;
    assert.equal(run.conclusion, 'success', `CI did not succeed on ${source}.`);
    await checkJobs(api, run, required);

    return run.id;
  }

  throw new Error(`Timed out waiting for main CI on ${source}.`);
}

export async function originalBuild(api, id) {
  assert.match(id, number, 'Provide the original build run ID.');
  const run = await api.get(`/actions/runs/${id}`);
  checkRun(run, 'release');
  assert(['schedule', 'workflow_dispatch'].includes(run.event));
  assert.equal(String(run.id), id);
  assert.equal(
    run.run_attempt,
    1,
    'Re-run attempts cannot supply release artifacts.',
  );

  assert.equal(run.status, 'completed');
  await checkJobs(api, run, ['drafts', 'plan', 'mac', 'linux', 'verify']);

  return run;
}

// A release can be building while main advances. Unrelated changes are
// fine, but a new reviewed version must never be silently superseded.
export async function requireCurrentRelease(api, cwd) {
  const path = join(cwd, manifest);
  const message = 'The release proposal on main has changed.';

  if (!existsSync(path)) {
    const changes = await api.get(
      `/commits?sha=main&path=${manifest}&per_page=1`,
    );

    assert.deepEqual(changes, [], message);

    return;
  }

  const {content, encoding} = await api.get(`/contents/${manifest}?ref=main`);
  assert.equal(encoding, 'base64');
  assert.equal(
    Buffer.from(content, 'base64').toString('utf8'),
    readFileSync(path, 'utf8'),
    message,
  );
}

const planPath = env => join(env.RUNNER_TEMP, 'release-plan.json');
const digest = plan =>
  createHash('sha256').update(JSON.stringify(plan)).digest('hex');

// Only the planning job writes this artifact. Neither a rehearsal nor a
// recovery run can supply a new set of release instructions.
export function readPlan(env) {
  const plan = JSON.parse(readFileSync(planPath(env), 'utf8'));
  assert.equal(digest(plan), env.PLAN_HASH, 'Wrong release plan artifact.');
  assert.equal(plan.repository, repository);
  assert.equal(plan.source, env.SOURCE);
  assert.equal(plan.build, env.BUILD_RUN);
  assert.equal(String(plan.ci), env.CI_RUN);
  assert.equal(plan.release.version, env.VERSION);
  assert.equal(plan.release.target, env.TARGET);

  return plan.release;
}

async function recoverPlan(api, cwd, env) {
  const run = await originalBuild(api, env.BUILD_RUN);
  const plan = JSON.parse(readFileSync(planPath(env), 'utf8'));
  const {source, head, mode, release} = plan;
  assert.equal(plan.repository, repository);
  assert.equal(plan.build, env.BUILD_RUN);
  assert.equal(head, run.head_sha);
  assert.match(source, /^[a-f0-9]{40}$/);
  assert(['release', 'prepared', 'nightly'].includes(mode));
  assert.equal(
    run.event,
    mode === 'nightly' ? 'schedule' : 'workflow_dispatch',
  );

  git(cwd, 'merge-base', '--is-ancestor', source, head);
  git(cwd, 'merge-base', '--is-ancestor', head, 'HEAD');
  assert.equal(
    git(cwd, 'diff', '--name-only', source, 'HEAD', '--', manifest),
    '',
    'A newer proposal superseded this run.',
  );

  if (mode === 'prepared') {
    assert.deepEqual(release, releaseAt(cwd, source));
  } else {
    if (mode === 'release') assert.equal(source, head);
    assert(['desktop', 'all'].includes(release.target));
    const {previous, version, notes} = release;
    assert([repository, legacyRepository].includes(previous.repository));
    assert(versionOf(previous.tag));
    if (mode === 'nightly') assert.equal(previous.repository, repository);
    assert.equal(
      version,
      proposedVersion(packageAt(cwd, source).version, 'patch', previous),
    );

    checkNotes(notes);
  }

  if (env.OPERATION === 'publish' && release.target === 'all')
    assert.equal(
      env.COMBINED_ENABLED,
      'true',
      'Enable WERK_COMBINED_RELEASES after testing cloud recovery.',
    );

  return plan;
}

function releaseOutputs(plan, operation) {
  const {build, source, ci, release, mode} = plan;
  // The migration release and reviewed proposals stay in draft until the
  // owner explicitly dispatches publish. Recovery can never auto-promote.
  const autopublish =
    operation === 'build' &&
    mode !== 'prepared' &&
    release.previous.repository === repository;

  return {
    operation,
    build,
    source,
    ci,
    version: release.version,
    target: release.target,
    autopublish,
    hash: digest(plan),
  };
}

export async function planRelease(api, env, cwd, legacy) {
  const {GITHUB_SHA: head, GITHUB_RUN_ID: build} = env;
  assert.equal(env.GITHUB_REPOSITORY, repository);
  assert.equal(env.GITHUB_REF, 'refs/heads/main');
  assert.equal(
    env.GITHUB_RUN_ATTEMPT,
    '1',
    'Use a new dispatch for release operations.',
  );

  assert.equal(git(cwd, 'rev-parse', 'HEAD').trim(), head);
  assert.match(build, number);
  const nightly = env.GITHUB_EVENT_NAME === 'schedule';
  if (!nightly) assert.equal(env.GITHUB_EVENT_NAME, 'workflow_dispatch');
  const mode = nightly ? 'nightly' : env.OPERATION;
  if (!nightly)
    assert(
      [
        'release',
        'prepared',
        'rehearse',
        'cloud',
        'recover',
        'publish',
      ].includes(mode),
      'Unknown release operation.',
    );

  const resume = mode === 'publish' || mode === 'recover';
  if (!resume) assert(!env.BUILD_RUN, 'Unexpected build run ID.');
  if (nightly && env.NIGHTLY_ENABLED !== 'true')
    return {operation: 'skip', reason: 'Nightly releases are disabled.'};

  let plan;

  if (resume) {
    plan = await recoverPlan(api, cwd, env);
  } else if (mode !== 'rehearse' && mode !== 'cloud') {
    assert(
      env.DRAFT_TAGS,
      'Missing draft version list from the protected lookup.',
    );

    const candidate = await selectCandidate(
      api,
      cwd,
      head,
      mode,
      await history(api, legacy, JSON.parse(env.DRAFT_TAGS)),
      env.COMBINED_ENABLED === 'true',
      env,
    );

    if (candidate.skip) return {operation: 'skip', reason: candidate.skip};
    plan = {
      repository,
      mode,
      build,
      head,
      source: candidate.source,
      release: candidate.release,
    };
  }

  const source = plan?.source ?? head;
  // A schedule can intentionally select an earlier green push. Recovery
  // also checks the current workflow commit before using old artifacts.
  const [ci] = await Promise.all(
    [...new Set(nightly ? [source] : [source, head])].map(sha =>
      requireCI(api, sha, 180, cwd),
    ),
  );

  if (!nightly) {
    const main = await api.get('/git/ref/heads/main');
    assert.equal(
      main.object.sha,
      head,
      'Stale dispatch. Run again from current main.',
    );
  }

  if (!plan)
    return {
      operation: mode,
      source,
      build,
      target: mode === 'cloud' ? 'cloud' : 'desktop',
      version: packageAt(cwd, source).version,
      ci,
    };

  if (resume) {
    assert.equal(plan.ci, ci, 'CI evidence belongs to a different run.');

    return releaseOutputs(plan, mode);
  }

  plan.ci = ci;
  writeFileSync(planPath(env), JSON.stringify(plan));

  return releaseOutputs(plan, 'build');
}

if (import.meta.main) {
  const {reason, ...result} = await planRelease(
    github(repository, process.env.GH_TOKEN),
    process.env,
    process.cwd(),
  );

  if (reason) {
    console.log(reason);
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, reason + '\n');
  }

  for (const [name, value] of Object.entries(result)) {
    assert(!/[\r\n]/.test(value));
    appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
  }
}
