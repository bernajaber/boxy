import assert from 'node:assert/strict';
import {test} from 'node:test';

import {MockLanguageModelV4} from 'ai/test';

import {
  cleanBranchSlug,
  configFromCatalog,
  configFromCustom,
  DEFAULT_SMALL_MODELS,
  detectTopicShift,
  extractThreadTopics,
  generateThreadNames,
  generateThreadTitle,
  isTrivialFollowUp,
  memoryLimits,
  minimalReasoning,
  snapshotCatalog,
  titleModelConfig,
} from '../../src/index.ts';
import {cleanTitle} from '../../src/intelligence/models/thread-title.ts';

const catalog = snapshotCatalog();

test("titles with the provider's small model, on the thread model's credential and endpoint", () => {
  const thread = {
    ...configFromCatalog(catalog, 'openai', 'gpt-5.5')!,
    credentialId: 'c1',
    baseURL: 'https://x.test',
  };

  const title = titleModelConfig(catalog, thread);
  assert.equal(title.modelId, DEFAULT_SMALL_MODELS.openai);
  assert.equal(title.credentialId, 'c1');
  assert.equal(title.baseURL, 'https://x.test');
  assert.equal(title.effort, 'none');
});

test("titles Anthropic threads with the provider's small model at its lowest effort", () => {
  const title = titleModelConfig(
    catalog,
    configFromCatalog(catalog, 'anthropic', 'claude-sonnet-5-5')!,
  );

  assert.equal(title.modelId, DEFAULT_SMALL_MODELS.anthropic);
  assert.equal(title.reasoning?.via, 'effort');
  assert.equal(title.effort, 'low');
});

test('every default small model is in the catalog', () => {
  for (const [providerId, modelId] of Object.entries(DEFAULT_SMALL_MODELS))
    assert.ok(
      configFromCatalog(catalog, providerId, modelId),
      `${providerId}/${modelId}`,
    );
});

test('the default small models leave memory room to write and think', () => {
  const limits = (providerId: string, modelId: string) =>
    memoryLimits(
      titleModelConfig(
        catalog,
        configFromCatalog(catalog, providerId, modelId)!,
      ),
    );

  assert.deepEqual(limits('anthropic', 'claude-opus-4-6'), {
    maxOutput: 128_000,
    thinkingTokens: 10_000,
  });

  assert.deepEqual(limits('openai', 'gpt-5.5'), {
    maxOutput: 128_000,
    thinkingTokens: 0,
  });

  assert.deepEqual(limits('google', 'gemini-4-hydrogen'), {
    maxOutput: 65_536,
    thinkingTokens: 10_000,
  });
});

test("falls back to the thread's own model when the provider has no small one", () => {
  const custom = configFromCustom('custom/1', {
    name: 'Local',
    modelId: 'llama',
    adapter: 'openai-compatible',
    contextWindow: 8000,
    reasoning: 'toggle',
  });

  const title = titleModelConfig(catalog, custom);
  assert.equal(title.modelId, 'llama');
  assert.equal(title.effort, 'off');
});

test('cleans up what the model replies', () => {
  assert.equal(
    cleanTitle('"Fix login redirect bug."\n'),
    'Fix login redirect bug',
  );

  assert.equal(cleanTitle('Title: Add dark mode'), 'Add dark mode');
  assert.equal(
    cleanTitle('**Refactor settings store**\nBecause…'),
    'Refactor settings store',
  );

  assert.equal(cleanTitle('  \n'), null);
  assert.equal(cleanTitle('x'.repeat(80))?.length, 60);
  // Cut between the halves of the emoji.
  assert.equal(cleanTitle(`${'x'.repeat(58)}🚀 launch`), `${'x'.repeat(58)}…`);
});

test('generates a title from the first message', async () => {
  const model = new MockLanguageModelV4({
    doGenerate: async () => ({
      content: [
        {type: 'text', text: JSON.stringify({title: 'Thread auto-titling'})},
      ],
      finishReason: {unified: 'stop', raw: 'stop'},
      usage: {
        inputTokens: {total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0},
        outputTokens: {total: 5, text: 5, reasoning: 0},
      },
      warnings: [],
    }),
  });

  assert.equal(
    await generateThreadTitle({
      model,
      message: 'Make a small model title my threads',
    }),
    'Thread auto-titling',
  );
});

test('minimal reasoning picks the level that thinks least', () => {
  const flash = configFromCatalog(catalog, 'google', 'gemini-3.6-flash')!;
  assert.equal(minimalReasoning(flash).effort, 'minimal');
  // Without a budget the model doesn't think at all.
  const haiku = configFromCatalog(catalog, 'anthropic', 'claude-haiku-4-5')!;
  assert.equal(minimalReasoning(haiku).reasoning, null);
});

const mockJsonModel = (payload: unknown) =>
  new MockLanguageModelV4({
    doGenerate: async () => ({
      content: [{type: 'text', text: JSON.stringify(payload)}],
      finishReason: {unified: 'stop', raw: 'stop'},
      usage: {
        inputTokens: {total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0},
        outputTokens: {total: 10, text: 10, reasoning: 0},
      },
      warnings: [],
    }),
  });

test('isTrivialFollowUp skips short acks and keeps substantive messages', () => {
  assert.equal(isTrivialFollowUp('looks good!'), true);
  assert.equal(isTrivialFollowUp('yes do it'), true);
  assert.equal(
    isTrivialFollowUp(
      'Switching gears: check why staging endpoints are returning 429s',
    ),
    false,
  );
});

test('detectTopicShift returns cleaned title on shift and null on same topic or trivial follow-up', async () => {
  let called = false;
  const untouched = new MockLanguageModelV4({
    doGenerate: async () => {
      called = true;
      throw new Error('should not be called');
    },
  });

  assert.equal(
    await detectTopicShift({
      model: untouched,
      currentTopic: 'Track Guardrails usage',
      message: 'looks good',
    }),
    null,
  );

  assert.equal(called, false);

  assert.equal(
    await detectTopicShift({
      model: mockJsonModel({shifted: false, title: ''}),
      currentTopic: 'Track Guardrails usage',
      message:
        'Can you also filter out self-hosted community instances from that funnel?',
    }),
    null,
  );

  assert.equal(
    await detectTopicShift({
      model: mockJsonModel({
        shifted: true,
        title: '"Q4 eval dashboard latency."',
      }),
      currentTopic: 'Track Guardrails usage',
      message:
        'Switching gears: check the Q4 eval dashboard p95 latency spikes since Tuesday.',
    }),
    'Q4 eval dashboard latency',
  );
});

test('detectTopicShift requires every field, as OpenAI strict mode does', async () => {
  const model = mockJsonModel({shifted: false, title: ''});

  await detectTopicShift({
    model,
    currentTopic: 'Track Guardrails usage',
    message: 'Can you also filter out self-hosted community instances?',
  });

  const format = model.doGenerateCalls[0]?.responseFormat;
  assert.ok(format?.type === 'json');
  assert.deepEqual(format.schema?.required, ['shifted', 'title']);
});

test('detectTopicShift reads an omitted title as empty, for providers that do not enforce the schema', async () => {
  assert.equal(
    await detectTopicShift({
      model: mockJsonModel({shifted: false}),
      currentTopic: 'Track Guardrails usage',
      message: 'Can you also filter out self-hosted community instances?',
    }),
    null,
  );
});

test('extractThreadTopics validates turn indices, fills missing turn 0, and dedupes adjacent labels', async () => {
  const model = mockJsonModel({
    topics: [
      {turnIndex: 99, title: 'Hallucinated turn'},
      {turnIndex: 3, title: 'Staging endpoint retry backoff'},
      {turnIndex: 4, title: 'staging endpoint retry backoff'},
      {turnIndex: 6, title: 'Q4 eval dashboard latency'},
    ],
  });

  const result = await extractThreadTopics({
    model,
    threadTitle: 'How to track Guardrails usage',
    turns: [
      {turnIndex: 0, text: 'How should we track Guardrails usage in PostHog?'},
      {
        turnIndex: 3,
        text: 'Why are staging model endpoints hitting 429 retry backoff?',
      },
      {turnIndex: 4, text: 'Can we check the staging rate limit bucket?'},
      {
        turnIndex: 6,
        text: 'Finally check the Q4 eval dashboard p95 latency spikes.',
      },
    ],
  });

  assert.deepEqual(result, [
    {turnIndex: 0, label: 'How to track Guardrails usage'},
    {turnIndex: 3, label: 'Staging endpoint retry backoff'},
    {turnIndex: 6, label: 'Q4 eval dashboard latency'},
  ]);
});

test('cleanBranchSlug keeps a-z, 0-9 and single hyphens, within 40 characters', () => {
  assert.equal(
    cleanBranchSlug('Fix Login_Redirect  loop!'),
    'fix-login-redirect-loop',
  );

  assert.equal(cleanBranchSlug('--add//dark-mode--'), 'add-dark-mode');
  assert.equal(cleanBranchSlug('werk/fix-login-loop'), 'fix-login-loop');
  assert.equal(
    cleanBranchSlug('refs/heads/werk/add-dark-mode'),
    'add-dark-mode',
  );

  assert.equal(
    cleanBranchSlug('foo..bar@{0}~1^2:baz.lock'),
    'foo-bar-0-1-2-baz-lock',
  );

  assert.equal(cleanBranchSlug('???'), null);
  assert.equal(cleanBranchSlug('   '), null);
  assert.equal(cleanBranchSlug('日本語のタスク'), null);
  assert.equal(cleanBranchSlug('a'.repeat(45)), null);

  const long = cleanBranchSlug(
    'implement-a-really-long-descriptive-branch-name-here',
  );

  assert.ok(long && long.length <= 40 && !long.endsWith('-'));
});

test('generates a title and a branch slug in one call', async () => {
  const model = mockJsonModel({
    title: 'Fix login redirect loop',
    slug: 'werk/Fix login redirect loop!',
  });

  assert.deepEqual(
    await generateThreadNames({model, message: 'Login loops', branch: true}),
    {title: 'Fix login redirect loop', slug: 'fix-login-redirect-loop'},
  );

  assert.equal(model.doGenerateCalls.length, 1);
  const format = model.doGenerateCalls[0]?.responseFormat;
  assert.ok(format?.type === 'json');
  assert.deepEqual(format.schema?.required, ['title', 'slug']);
});

test('generateThreadNames skips blank messages and tolerates an omitted slug', async () => {
  let called = false;
  const untouched = new MockLanguageModelV4({
    doGenerate: async () => {
      called = true;
      throw new Error('should not be called');
    },
  });

  assert.deepEqual(
    await generateThreadNames({model: untouched, message: '   ', branch: true}),
    {title: null, slug: null},
  );

  assert.equal(called, false);

  assert.deepEqual(
    await generateThreadNames({
      model: mockJsonModel({title: 'Fix login redirect loop'}),
      message: 'Login loops',
      branch: true,
    }),
    {title: 'Fix login redirect loop', slug: null},
  );
});
