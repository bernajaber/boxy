import assert from 'node:assert/strict';
import {mkdtempSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

import {HOST_FLAG_DEFAULTS} from '@n8n-werk/host/desktop';

import {savedFlag, serverFlag} from '../src/main/server-flag';

/** settings.json as the host's SettingsStore writes it: flags the user set are kept under `featureFlags`. */
function save(dir: string, flags: unknown): void {
  writeFileSync(
    join(dir, 'settings.json'),
    JSON.stringify({policy: 'ask', featureFlags: flags}),
  );
}

test('the desktop starts with tasks, projects, board, and mods on and the other feature flags off', () => {
  assert.deepEqual(HOST_FLAG_DEFAULTS, {
    cloud: false,
    board: true,
    todos: true,
    voiceControl: false,
    mods: true,
    projects: true,
  });
});

test('the server flag is read from settings, else on', () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-flag-'));

  assert.equal(serverFlag(dir, ''), true, 'no settings: on');

  save(dir, {cloud: true});
  assert.equal(serverFlag(dir, ''), true, 'not set: on');

  save(dir, {server: false});
  assert.equal(serverFlag(dir, ''), false, 'the user turned it off');

  save(dir, {server: true});
  assert.equal(serverFlag(dir, ''), true, 'the user turned it on');

  assert.equal(serverFlag(dir, '0'), false, 'N8N_LOOP_SERVER wins');
  save(dir, {server: false});
  assert.equal(serverFlag(dir, '1'), true);
});

test('flags saved as a list by older builds read as the store reads them', () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-flag-'));
  save(dir, ['factory']);
  assert.equal(serverFlag(dir, ''), true, 'not listed: the default');
  assert.equal(savedFlag(dir, 'cloud', false), false);
  save(dir, ['cloud']);
  assert.equal(savedFlag(dir, 'cloud', false), true);
});

test('unreadable settings fall back rather than fail the launch', () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-flag-'));
  writeFileSync(join(dir, 'settings.json'), '{not json');
  assert.equal(serverFlag(dir, ''), true);
});
