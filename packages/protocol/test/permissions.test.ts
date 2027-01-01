import assert from 'node:assert/strict';
import {test} from 'node:test';

import {
  allowedFolders,
  type PermissionRule,
  rulesForWorkspace,
  sameRule,
} from '../src/index.ts';

const folder = (directory: string, workspace?: string): PermissionRule => ({
  decision: 'allow',
  match: {kind: 'external', directory, ...(workspace ? {workspace} : {})},
});

test("a project gets its own folders and everyone's, not other projects'", () => {
  const rules: PermissionRule[] = [
    folder('/work/shared'),
    folder('/work/api', 'p1'),
    folder('/work/web', 'p2'),
    {decision: 'allow', match: {kind: 'exec', command: 'pnpm test *'}},
  ];

  assert.equal(rulesForWorkspace(rules, 'p1').length, 3);
  assert.deepEqual(allowedFolders(rules, 'p1'), ['/work/shared', '/work/api']);
  assert.deepEqual(allowedFolders(rules, 'p3'), ['/work/shared']);
});

test('compares permission rules independent of property order', () => {
  const a: PermissionRule = {
    decision: 'allow',
    match: {kind: 'exec', command: 'test'},
  };

  const b: PermissionRule = {
    match: {command: 'test', kind: 'exec'},
    decision: 'allow',
  };

  assert.equal(sameRule(a, b), true);
  assert.equal(sameRule(a, {decision: 'deny', match: b.match}), false);
});

test('an omitted sandbox flag equals an explicit false flag', () => {
  const a: PermissionRule = {
    decision: 'allow',
    match: {kind: 'exec', command: 'test'},
  };

  const b: PermissionRule = {
    decision: 'allow',
    match: {kind: 'exec', command: 'test', outsideSandbox: false},
  };

  assert.equal(sameRule(a, b), true);
  assert.equal(
    sameRule(a, {
      decision: 'allow',
      match: {kind: 'exec', command: 'test', outsideSandbox: true},
    }),
    false,
  );
});
