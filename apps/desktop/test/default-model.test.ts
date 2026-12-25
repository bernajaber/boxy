import assert from 'node:assert/strict';
import {test} from 'node:test';

import {
  defaultModel,
  providerForKey,
  providerToSwitchTo,
} from '../src/renderer/src/features/onboarding/default-model.ts';

const m = (id: string, releaseDate: string) => ({
  id,
  name: id,
  contextWindow: 200_000,
  reasoning: null,
  releaseDate,
});

test('anthropic starts on its newest Sonnet, not the newer Opus', () => {
  const models = [
    m('claude-opus-5-5', '2026-09-22'),
    m('claude-sonnet-5', '2026-06-29'),
    m('claude-sonnet-5-5', '2026-09-28'),
  ];

  assert.equal(defaultModel('anthropic', models)?.id, 'claude-sonnet-5-5');
  assert.equal(
    defaultModel('anthropic', [
      m('claude-opus-5-5', '2026-09-22'),
      m('claude-sonnet-5-5-20260928', '2026-09-28'),
    ])?.id,
    'claude-opus-5-5',
  );
});

test('openai skips mini, pro and codex variants', () => {
  const models = [
    m('gpt-6-mini', '2026-10-01'),
    m('gpt-6-pro', '2026-10-01'),
    m('gpt-6.1-sol', '2026-09-29'),
    m('gpt-5', '2025-08-01'),
  ];

  assert.equal(defaultModel('openai', models)?.id, 'gpt-6.1-sol');
});

test('google starts on its flagship, not a newer image or open model', () => {
  const models = [
    m('gemini-4-pro-image-preview', '2026-11-20'),
    m('gemma-4-26b-a4b-it', '2026-11-10'),
    m('gemini-4-hydrogen', '2026-11-01'),
    m('gemini-3.8-flash', '2026-08-01'),
  ];

  assert.equal(defaultModel('google', models)?.id, 'gemini-4-hydrogen');
});

test('falls back to the newest model, and to nothing for an empty provider', () => {
  assert.equal(
    defaultModel('other', [m('a-mini', '2026-01-01')])?.id,
    'a-mini',
  );

  assert.equal(defaultModel('anthropic', []), undefined);
});

test("detects the provider from a key's prefix", () => {
  assert.equal(providerForKey(' sk-ant-abc'), 'anthropic');
  assert.equal(providerForKey('sk-or-v1-abc'), 'openrouter');
  assert.equal(providerForKey('sk-proj-abc'), 'openai');
  assert.equal(providerForKey('hello'), null);
});

test('a pasted key switches provider, except away from Custom or Bifrost', () => {
  assert.equal(providerToSwitchTo('sk-proj-abc', 'anthropic'), 'openai');
  assert.equal(providerToSwitchTo('sk-ant-abc', 'openai'), 'anthropic');
  assert.equal(providerToSwitchTo('sk-proj-abc', 'openai'), null);
  assert.equal(providerToSwitchTo('hello', 'anthropic'), null);

  for (const key of [
    'sk-litellm-abc',
    'sk-ant-abc',
    'sk-or-v1-abc',
    'AIzaabc',
  ]) {
    assert.equal(providerToSwitchTo(key, 'local'), null, key);
  }

  assert.equal(providerToSwitchTo('sk-proj-abc', 'bifrost'), null);
  assert.equal(providerToSwitchTo('sk-bf-abc', 'bifrost'), null);
});
