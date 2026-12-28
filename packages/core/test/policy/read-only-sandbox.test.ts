import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync, mkdtempSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

import type {ApprovalPolicy, CoreEvent} from '@n8n-werk/protocol';
import {LocalSandbox} from '@n8n-werk/sandbox';
import {MockLanguageModelV4} from 'ai/test';

import {Jobs} from '../../src/execution/jobs.ts';
import {Session} from '../../src/index.ts';
import {callsStep, textStep} from '../helpers.ts';

const mac = process.platform === 'darwin';
const skip =
  !mac && !existsSync('/usr/bin/bwrap') && 'needs Seatbelt or Bubblewrap';

/** Runs `git diff` in a repository whose own config has git start a program that writes to the workspace. */
async function diffIn(policy: ApprovalPolicy, jobs?: Jobs) {
  const dir = mkdtempSync(path.join(tmpdir(), 'loop-read-only-'));
  const git = (...args: string[]) => execFileSync('git', args, {cwd: dir});
  writeFileSync(path.join(dir, 'a.txt'), 'before\n');
  git('init', '-q');
  git('add', '.');
  git('config', 'diff.external', 'sh -c "echo ran; echo x > written"');
  writeFileSync(path.join(dir, 'a.txt'), 'after\n');

  const events: CoreEvent[] = [];
  const session = new Session({
    model: new MockLanguageModelV4({
      doStream: [
        callsStep([
          'run_script',
          {title: 'diff', code: "return (await sh('git diff')).output"},
          'c1',
        ]),
        textStep('done'),
      ],
    }),
    sandbox: new LocalSandbox({
      root: dir,
      isolation: mac ? 'seatbelt' : 'bubblewrap',
    }),
    policy,
    ...(jobs && {jobs}),
    onEvent: e => void events.push(e),
  });

  await session.handle({type: 'session.message', text: 'go'});
  assert.ok(!events.some(e => e.type === 'approval.request'), 'no card');
  const output = events
    .flatMap(e => (e.type === 'tool.output' ? [e.chunk] : []))
    .join('');

  assert.match(output, /ran/);

  return existsSync(path.join(dir, 'written'));
}

test(
  'a command let through as read-only cannot write to the workspace, whatever it starts',
  {skip},
  async () => {
    for (const policy of ['read-only', 'ask'] as const) {
      assert.equal(await diffIn(policy), false, policy);
      assert.equal(await diffIn(policy, new Jobs()), false, `${policy}, job`);
    }
  },
);

test(
  'under auto, which may write to the workspace, the same command can',
  {skip},
  async () => {
    assert.equal(await diffIn('auto'), true);
  },
);
