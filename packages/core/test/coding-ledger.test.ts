import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import type {ModelMessage} from 'ai';

import {
  reduceCodingLedger,
  renderCodingLedger,
} from '../src/intelligence/memory/coding-ledger.ts';

function toolCallMsg(
  calls: {
    toolCallId: string;
    toolName: string;
    input: Record<string, unknown>;
  }[],
): ModelMessage {
  return {
    role: 'assistant',
    content: calls.map(c => ({type: 'tool-call' as const, ...c})),
  };
}

function toolResultMsg(
  results: {
    toolCallId: string;
    toolName: string;
    value: string;
    error?: boolean;
  }[],
): ModelMessage {
  return {
    role: 'tool',
    content: results.map(r => ({
      type: 'tool-result' as const,
      toolCallId: r.toolCallId,
      toolName: r.toolName,
      output: r.error
        ? {type: 'error-text' as const, value: r.value}
        : {type: 'text' as const, value: r.value},
    })),
  };
}

describe('coding-ledger deterministic reducer', () => {
  it('tracks modified, created, and read-only files and command statuses', () => {
    const history: ModelMessage[] = [
      {role: 'user', content: 'Fix the migration and run tests'},
      toolCallMsg([
        {
          toolCallId: 'c1',
          toolName: 'read_file',
          input: {
            path: 'packages/host/src/data/pg/migrations.ts',
            offset: 100,
            limit: 50,
          },
        },
        {
          toolCallId: 'c2',
          toolName: 'read_file',
          input: {
            path: 'packages/host/src/memory/thread-search.ts',
            offset: 1,
            limit: 80,
          },
        },
      ]),
      toolResultMsg([
        {toolCallId: 'c1', toolName: 'read_file', value: '100| ...'},
        {toolCallId: 'c2', toolName: 'read_file', value: '1| ...'},
      ]),
      toolCallMsg([
        {
          toolCallId: 'c3',
          toolName: 'edit_file',
          input: {
            path: 'packages/host/src/data/pg/migrations.ts',
            old_string: 'a',
            new_string: 'b',
          },
        },
        {
          toolCallId: 'c4',
          toolName: 'write_file',
          input: {
            path: 'packages/core/src/intelligence/memory/coding-ledger.ts',
            content: 'export {}',
          },
        },
      ]),
      toolResultMsg([
        {toolCallId: 'c3', toolName: 'edit_file', value: 'Edited'},
        {toolCallId: 'c4', toolName: 'write_file', value: 'Wrote'},
      ]),
      toolCallMsg([
        {
          toolCallId: 'c5',
          toolName: 'run_command',
          input: {command: 'pnpm --filter @n8n-werk/core typecheck'},
        },
        {
          toolCallId: 'c6',
          toolName: 'run_command',
          input: {command: 'pnpm --filter @n8n-werk/core test'},
        },
      ]),
      toolResultMsg([
        {toolCallId: 'c5', toolName: 'run_command', value: 'ok\n[exit code 0]'},
        {
          toolCallId: 'c6',
          toolName: 'run_command',
          value: 'AssertionError: expected 1 to equal 2\n[exit code 1]',
        },
      ]),
    ];

    const ledger = reduceCodingLedger(history);

    assert.equal(ledger.modifiedFiles.length, 2);
    assert.deepEqual(
      ledger.modifiedFiles.map(f => [f.path, f.action, f.edits]),
      [
        ['packages/host/src/data/pg/migrations.ts', 'edited', 1],
        [
          'packages/core/src/intelligence/memory/coding-ledger.ts',
          'created',
          1,
        ],
      ],
    );

    assert.equal(ledger.readOnlyFiles.length, 1);
    assert.equal(
      ledger.readOnlyFiles[0]!.path,
      'packages/host/src/memory/thread-search.ts',
    );

    assert.equal(ledger.readOnlyFiles[0]!.lastLineRange, 'L1-80');

    assert.equal(ledger.commands.length, 2);
    assert.equal(ledger.failingCommands.length, 1);
    assert.equal(ledger.failingCommands[0]!.exitCode, 1);
    assert.match(
      ledger.failingCommands[0]!.errorSnippet ?? '',
      /AssertionError/,
    );

    const rendered = renderCodingLedger(ledger);
    assert.ok(rendered);
    assert.match(
      rendered,
      /packages\/host\/src\/data\/pg\/migrations\.ts.*edited x1/,
    );

    assert.match(rendered, /coding-ledger\.ts.*created/);
    assert.match(rendered, /FAIL \(exit 1\)/);
  });

  it('returns undefined when there is no coding tool activity', () => {
    const ledger = reduceCodingLedger([
      {role: 'user', content: 'Hello'},
      {role: 'assistant', content: 'Hi there!'},
    ]);

    assert.equal(renderCodingLedger(ledger), undefined);
  });

  it('ignores execution-denied, not-run, cancelled, and interrupted calls', () => {
    const history: ModelMessage[] = [
      toolCallMsg([
        {
          toolCallId: 'd1',
          toolName: 'write_file',
          input: {path: 'denied.ts', content: 'x'},
        },
        {
          toolCallId: 'd2',
          toolName: 'edit_file',
          input: {path: 'not-run.ts', old_string: 'a', new_string: 'b'},
        },
        {
          toolCallId: 'd3',
          toolName: 'edit_file',
          input: {path: 'cancelled.ts', old_string: 'a', new_string: 'b'},
        },
        {
          toolCallId: 'd4',
          toolName: 'run_command',
          input: {command: 'pnpm test'},
        },
      ]),
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'd1',
            toolName: 'write_file',
            output: {type: 'execution-denied', reason: 'User declined'},
          },
          {
            type: 'tool-result',
            toolCallId: 'd2',
            toolName: 'edit_file',
            output: {
              type: 'text',
              value: 'Not run: Boxy stopped before this call ran.',
            },
          },
          {
            type: 'tool-result',
            toolCallId: 'd3',
            toolName: 'edit_file',
            output: {
              type: 'text',
              value: 'Cancelled: the user stopped the agent.',
            },
          },
          {
            type: 'tool-result',
            toolCallId: 'd4',
            toolName: 'run_command',
            output: {
              type: 'text',
              value: 'Interrupted: Boxy stopped while this call was running.',
            },
          },
        ],
      },
    ];

    const ledger = reduceCodingLedger(history);
    assert.equal(ledger.modifiedFiles.length, 0);
    assert.equal(ledger.commands.length, 0);
    assert.equal(renderCodingLedger(ledger), undefined);
  });

  it('classifies timed-out, stopped, and backgrounded commands without marking them ok', () => {
    const history: ModelMessage[] = [
      toolCallMsg([
        {toolCallId: 'c1', toolName: 'run_command', input: {command: 'cmd-to'}},
        {
          toolCallId: 'c2',
          toolName: 'run_command',
          input: {command: 'cmd-stop'},
        },
        {toolCallId: 'c3', toolName: 'run_command', input: {command: 'cmd-bg'}},
        {
          toolCallId: 'c4',
          toolName: 'run_command',
          input: {command: 'cmd-bg2'},
        },
      ]),
      toolResultMsg([
        {
          toolCallId: 'c1',
          toolName: 'run_command',
          value: 'running tests...\n[timed out]',
        },
        {
          toolCallId: 'c2',
          toolName: 'run_command',
          value: 'partial output\n[stopped]',
        },
        {
          toolCallId: 'c3',
          toolName: 'run_command',
          value: 'Started as job job_123. Use command_output to check on it.',
        },
        {
          toolCallId: 'c4',
          toolName: 'run_command',
          value:
            'Still running after 2m, so it keeps running as job job_456. All of its output goes to /tmp/job.log.',
        },
      ]),
    ];

    const ledger = reduceCodingLedger(history);
    assert.deepEqual(
      ledger.commands.map(c => [c.command, c.status, c.ok]),
      [
        ['cmd-to', 'timed_out', false],
        ['cmd-stop', 'stopped', false],
        ['cmd-bg', 'running', false],
        ['cmd-bg2', 'running', false],
      ],
    );

    assert.deepEqual(
      ledger.failingCommands.map(c => c.command),
      ['cmd-to'],
    );

    const rendered = renderCodingLedger(ledger) ?? '';
    assert.match(rendered, /cmd-to.*-> TIMED OUT/);
    assert.match(rendered, /cmd-stop.*-> STOPPED/);
    assert.match(rendered, /cmd-bg.*-> STARTED IN THE BACKGROUND/);
  });

  it('records nested file and shell operations from run_script scriptSteps', () => {
    const history: ModelMessage[] = [
      toolCallMsg([
        {
          toolCallId: 's1',
          toolName: 'run_script',
          input: {title: 'Edit and test', code: '...'},
        },
      ]),
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 's1',
            toolName: 'run_script',
            output: {type: 'text', value: '{"result": true}'},
            providerOptions: {
              rokura: {
                scriptSteps: [
                  {tool: 'read_file', subject: 'src/a.ts', status: 'ok'},
                  {tool: 'edit_file', subject: 'src/b.ts', status: 'ok'},
                  {tool: 'write_file', subject: 'src/c.ts', status: 'error'},
                  {
                    tool: 'run_command',
                    subject: 'pnpm test',
                    status: 'ok',
                    exitCode: 0,
                  },
                  {
                    tool: 'run_command',
                    subject: 'pnpm lint',
                    status: 'error',
                    exitCode: 2,
                    output: 'Error: unused var',
                  },
                  {
                    tool: 'run_command',
                    subject: 'rm -rf /',
                    status: 'denied',
                  },
                ],
              },
            },
          },
        ],
      },
    ];

    const ledger = reduceCodingLedger(history);
    assert.deepEqual(
      ledger.readOnlyFiles.map(f => f.path),
      ['src/a.ts'],
    );

    assert.deepEqual(
      ledger.modifiedFiles.map(f => [f.path, f.action]),
      [['src/b.ts', 'edited']],
    );

    assert.deepEqual(
      ledger.commands.map(c => [c.command, c.status, c.exitCode]),
      [
        ['pnpm test', 'ok', 0],
        ['pnpm lint', 'fail', 2],
      ],
    );

    // Raw intermediate command output from scriptSteps must never be copied into the ledger.
    const rendered = renderCodingLedger(ledger) ?? '';
    assert.match(rendered, /pnpm lint.*FAIL \(exit 2\)/);
    assert.doesNotMatch(rendered, /unused var/);
  });
});
