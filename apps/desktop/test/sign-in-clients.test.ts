import assert from 'node:assert/strict';
import test from 'node:test';

import type {McpView} from '@n8n-werk/protocol';

import {
  isN8nOnlyClient,
  signInFileOf,
  signInNote,
} from '../src/renderer/src/features/mcp/sign-in-clients.ts';

test('GitHub sign-in is open to everyone, Google and Slack are still n8n only', () => {
  assert.equal(isN8nOnlyClient('github'), false);
  assert.equal(isN8nOnlyClient('google'), true);
  assert.equal(isN8nOnlyClient('slack'), true);
  assert.doesNotMatch(signInNote('github', 'GitHub'), /n8n/);
});

test("Google and Slack are not n8n only once the user's own client is imported", () => {
  assert.equal(isN8nOnlyClient('google', ['google']), false);
  assert.equal(isN8nOnlyClient('slack', ['google']), true);
});

test("a view from a host that doesn't list imported clients has none", () => {
  const view = {clients: ['google']} as unknown as McpView;
  const file = signInFileOf(view, async () => {});
  assert.deepEqual(
    {available: file.available, imported: file.imported},
    {available: ['google'], imported: []},
  );
});
