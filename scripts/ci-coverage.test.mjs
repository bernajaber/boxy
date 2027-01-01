import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';

import {parse} from 'yaml';

const read = path =>
  readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

test('CI and the local gate include the omitted checks and exercise RLS', () => {
  const workflow = parse(read('.github/workflows/boxy-ci.yml'));
  const checks = workflow.jobs.check.steps
    .map(step => step.run ?? '')
    .join('\n');

  const local = JSON.parse(read('package.json')).scripts.check;

  for (const command of [
    'pnpm knip',
    'scripts/*.test.mjs',
    '.agents/skills/verify-werk/test/*.test.mjs',
    'packages/core/scripts/tb41/*.test.ts',
    'scripts/check-durable-threads.mjs',
  ]) {
    assert.ok(checks.includes(command), `CI omits ${command}`);
    assert.ok(local.includes(command), `local gate omits ${command}`);
  }

  const postgres = workflow.jobs.postgres.steps;
  assert.ok(
    postgres.some(step => (step.run ?? '').includes('create-app-user.mjs')),
  );

  const storage = postgres.find(
    step => step.name === 'Run RLS isolation tests as the application role',
  );

  assert.match(storage.env.LOOP_TEST_PG_URL, /^postgres:\/\/werk_app:/);
  assert.match(storage.run, /SharedPgPool multi-tenant RLS isolation/);
  assert.ok(
    postgres.indexOf(storage) <
      postgres.findIndex(
        step =>
          step.name ===
          'Storage contract and multi-host tests against Postgres',
      ),
    'RLS migrations must run before the administrative suite creates shared roles',
  );

  for (const workspace of ['cli', 'server']) {
    const scripts = JSON.parse(read(`apps/${workspace}/package.json`)).scripts;
    assert.ok(scripts.test.includes('test/**/*.test.ts'));
  }
});
