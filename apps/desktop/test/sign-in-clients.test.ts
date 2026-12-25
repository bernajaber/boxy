import assert from 'node:assert/strict';
import test from 'node:test';

import {
  isN8nOnlyClient,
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
