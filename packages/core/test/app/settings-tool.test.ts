import assert from 'node:assert/strict';
import {test} from 'node:test';

import type {LanguageModelV4StreamPart} from '@ai-sdk/provider';
import type {
  ApprovalPolicy,
  ClientMsg,
  CoreEvent,
  ModelSummary,
  PendingAction,
  SettingsRequest,
  SettingsView,
} from '@n8n-werk/protocol';
import {LocalSandbox} from '@n8n-werk/sandbox';
import {simulateReadableStream} from 'ai';
import {MockLanguageModelV4} from 'ai/test';

import {
  appTools,
  type Catalog,
  type OpenTurn,
  Session,
  type SettingsHost,
} from '../../src/index.ts';

const usage = {
  inputTokens: {total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0},
  outputTokens: {total: 5, text: 5, reasoning: 0},
};

const step = (chunks: LanguageModelV4StreamPart[]) => ({
  stream: simulateReadableStream({chunks}),
});

/** werk_settings is deferred, so the model reaches it through the tool catalog. */
const call = (input: object, id = 'c1') =>
  step([
    {
      type: 'tool-call',
      toolCallId: id,
      toolName: 'call_tool',
      input: JSON.stringify({
        namespace: 'werk',
        tool: 'werk_settings',
        arguments: input,
      }),
    },
    {
      type: 'finish',
      usage,
      finishReason: {unified: 'tool-calls', raw: 'tool_use'},
    },
  ]);

const done = () =>
  step([
    {type: 'text-start', id: 't'},
    {type: 'text-delta', id: 't', delta: 'Done.'},
    {type: 'text-end', id: 't'},
    {type: 'finish', usage, finishReason: {unified: 'stop', raw: 'end_turn'}},
  ]);

const SECRET = 'sk-test-never-in-the-transcript';

const reasoning = {
  via: 'effort' as const,
  levels: ['low', 'medium', 'high', 'max'],
};

const model = (
  id: string,
  name: string,
  providerId = 'anthropic',
): ModelSummary => ({
  id: `${providerId}/${id}`,
  name,
  providerId,
  providerName: providerId === 'anthropic' ? 'Anthropic' : 'OpenAI',
  modelId: id,
  source: 'catalog',
  adapter: providerId === 'anthropic' ? 'anthropic' : 'openai',
  contextWindow: 200_000,
  contextLimit: null,
  reasoning,
  effort: 'high',
  credentialId: null,
  price: null,
  keySource: 'missing',
});

const catalog: Catalog = {
  anthropic: {
    id: 'anthropic',
    name: 'Anthropic',
    adapter: 'anthropic',
    env: ['ANTHROPIC_API_KEY'],
    models: [
      {
        id: 'claude-sonnet-5-5',
        name: 'Claude Sonnet 5.5',
        providerId: 'anthropic',
        contextWindow: 200_000,
        maxOutput: 0,
        reasoning,
        releaseDate: '2026-05-01',
        input: [],
      },
      {
        id: 'claude-opus-4-5',
        name: 'Claude Opus 4.5',
        providerId: 'anthropic',
        contextWindow: 200_000,
        maxOutput: 0,
        reasoning,
        releaseDate: '2025-11-01',
        input: [],
      },
      {
        id: 'claude-opus-5',
        name: 'Claude Opus 5',
        providerId: 'anthropic',
        contextWindow: 200_000,
        maxOutput: 0,
        reasoning,
        releaseDate: '2026-02-01',
        input: [],
      },
    ],
  },
  openai: {
    id: 'openai',
    name: 'OpenAI',
    adapter: 'openai',
    env: ['OPENAI_API_KEY'],
    models: [
      {
        id: 'gpt-5.5',
        name: 'GPT-5.5',
        providerId: 'openai',
        contextWindow: 400_000,
        maxOutput: 0,
        reasoning: null,
        releaseDate: '2026-04-01',
        input: [],
      },
    ],
  },
};

/** A host keeping settings in memory, the way the desktop app keeps them in its store. */
function memoryHost() {
  const view: SettingsView = {
    policy: 'ask',
    rules: [],
    sandbox: true,
    network: 'off',
    credentials: [],
    models: [
      model('claude-sonnet-5-5', 'Claude Sonnet 5.5'),
      model('claude-opus-4-5', 'Claude Opus 4.5'),
    ],
    defaultModelId: 'anthropic/claude-sonnet-5-5',
    favoriteModels: [],
    smallModelId: null,
    subagentModelId: null,
    subagentAccess: 'read-only',
    subagentMaxSteps: 200,
    subagentTimeoutMinutes: 10,
    subagentMaxConcurrent: 4,
    observerModelId: null,
    decisionModelId: null,
    voiceModelId: null,
    voiceName: null,
    voiceSpokenReplies: false,
    voiceInputMode: 'live',
    pushSnapshots: false,
    messageWhileRunning: 'steer',
    memoryAskFirst: false,
    autoWorktrees: false,
    autoThreads: false,
    startThreadsIn: 'checkout',
    autoPullDefaultBranch: false,
    promptSuggestions: true,
    commitAttribution: false,
    worktreeCopy: ['.env*'],
    featureFlags: {
      cloud: false,
      board: false,
      todos: false,
      voiceControl: false,
      mods: false,
      projects: false,
    },
    archiveRetentionDays: 3,
    turnHistoryMB: 50,
    maxSteps: 200,
    maxImages: 50,
    botTeamMaxDepth: 4,
    theme: 'n8n',
    iconTheme: 'default',
    telemetryEnabled: true,
    daytona: {
      hasApiKey: false,
      apiUrl: null,
      hasGitToken: false,
      defaultPlacement: 'cloud',
      machineSize: 'medium',
    },
  };

  const keys = new Map<string, string>();
  const threads = new Map<string, string>();
  const policies = new Map<string, ApprovalPolicy>();
  const handled: SettingsRequest[] = [];
  const host: SettingsHost = {
    view: () => structuredClone(view),
    modelFor: threadId =>
      (threadId ? threads.get(threadId) : undefined) ?? view.defaultModelId,
    policyFor: threadId =>
      (threadId ? policies.get(threadId) : undefined) ?? view.policy,
    catalog: () => catalog,
    themes: () => [
      {id: 'anathem', name: 'Anathem'},
      {id: 'warm-paper', name: 'Warm paper'},
    ],
    handle(req) {
      handled.push(req);

      switch (req.type) {
        case 'settings.setTheme':
          view.theme = req.theme;

          return;

        case 'settings.setPolicy':
          view.policy = req.policy;

          return;

        case 'settings.setThreadAccess':
          if (req.policy) policies.set(req.threadId, req.policy);

          return;

        case 'settings.selectModel': {
          const m = view.models.find(m => m.id === req.modelId)!;
          if (req.effort) m.effort = req.effort;
          view.defaultModelId = m.id;
          if (req.threadId) threads.set(req.threadId, m.id);

          return;
        }

        case 'settings.addModels':
          for (const a of req.models) {
            if (a.kind !== 'catalog') continue;
            const c = catalog[a.providerId]!.models.find(
              m => m.id === a.modelId,
            )!;

            view.models.push(model(c.id, c.name, a.providerId));
          }

          return;

        case 'settings.addCredential': {
          if (!req.credential.apiKey) throw new Error('Enter an API key.');
          const id = `cred-${view.credentials.length + 1}`;
          keys.set(id, req.credential.apiKey);
          const {providerId, name} = req.credential;
          const connected = view.models.filter(
            m => m.providerId === providerId && !m.credentialId,
          );

          for (const m of connected)
            Object.assign(m, {credentialId: id, keySource: 'credential'});
          view.credentials.push({
            id,
            name,
            providerId,
            providerName: catalog[providerId]?.name ?? 'Custom endpoint',
            adapter: catalog[providerId]?.adapter ?? 'openai-compatible',
            hasKey: true,
            status: 'untested',
            modelCount: connected.length,
          });

          return;
        }

        case 'settings.removeCredential':
          view.credentials = view.credentials.filter(
            c => c.id !== req.credentialId,
          );

          return;
        default:
          throw new Error(`unexpected ${req.type}`);
      }
    },
  };

  return {host, view, keys, threads, policies, handled};
}

type Answer = (
  action: PendingAction,
  host: SettingsHost,
) => Omit<Extract<ClientMsg, {type: 'approval.respond'}>, 'type' | 'requestId'>;

function setup(
  steps: ReturnType<typeof step>[],
  answer: Answer,
  policy: ApprovalPolicy = 'ask',
) {
  const memory = memoryHost();
  const model = new MockLanguageModelV4({doStream: steps});
  const events: CoreEvent[] = [];
  /** Answers the session refused; the user then declines instead. */
  const refused: Error[] = [];
  const session: Session = new Session({
    model,
    policy,
    sandbox: new LocalSandbox({root: process.cwd(), isolation: 'none'}),
    loadTools: async () =>
      appTools({settings: {host: memory.host, threadId: 't1'}}),
    onEvent: e => {
      events.push(e);

      if (e.type === 'approval.request') {
        const {requestId} = e;
        session
          .handle({
            type: 'approval.respond',
            requestId,
            ...answer(e.action, memory.host),
          })
          .catch(err => {
            refused.push(err);

            return session.handle({
              type: 'approval.respond',
              requestId,
              decision: 'reject',
            });
          });
      }
    },
  });

  return {session, events, model, refused, ...memory};
}

const finished = (events: CoreEvent[]) =>
  events.flatMap(e => (e.type === 'tool.finished' ? [e] : []));

const approvals = (events: CoreEvent[]) =>
  events.flatMap(e => (e.type === 'approval.request' ? [e] : []));

const settingsProposal = (action: PendingAction) => {
  if (action.kind !== 'app' || action.proposal.domain !== 'settings')
    throw new Error('expected a settings proposal');

  return action.proposal;
};

test("reads run without asking and show the thread's model, the policy and the keys' status", async () => {
  const {session, events, model} = setup(
    [call({action: 'show'}), done()],
    () => ({decision: 'reject'}),
  );

  await session.handle({type: 'session.message', text: 'what model am I on?'});
  assert.equal(approvals(events).length, 0);
  const output = finished(events)[0]?.output ?? '';
  assert.match(output, /This thread's approval policy: Ask first/);
  assert.match(output, /This thread runs on: Claude Sonnet 5\.5/);
  assert.match(output, /Claude Opus 4\.5 · Anthropic .* no API key/);
  // Deferred: not in the tool list, but in the catalog, and the call shows as the tool it ran.
  assert.ok(
    !model.doStreamCalls[0]?.tools?.some(t => t.name === 'werk_settings'),
  );

  const [system, first] = model.doStreamCalls[0]?.prompt ?? [];
  assert.match(
    JSON.stringify(system),
    /Boxy's own setup.*werk_settings \(in the tool catalog's werk namespace\)/,
  );

  assert.match(
    JSON.stringify(first),
    /# Tool catalog\\n- werk \(Boxy's settings: .*\): werk_settings/,
  );

  assert.ok(
    events.some(e => e.type === 'tool.started' && e.tool === 'werk_settings'),
  );
});

test('switching model is a proposal for this thread; approving switches it there whatever the card sent', async () => {
  const {session, events, handled, threads} = setup(
    [call({action: 'set_model', model: 'opus', effort: 'Max'}), done()],
    action => {
      const proposal = settingsProposal(action);
      const request = {
        ...proposal.request,
        threadId: 'someone-elses',
      } as SettingsRequest;

      return {
        decision: 'approve',
        revised: {kind: 'app', proposal: {...proposal, request}},
      };
    },
  );

  await session.handle({
    type: 'session.message',
    text: 'switch me to opus on max',
  });

  assert.deepEqual(approvals(events)[0]?.action, {
    kind: 'app',
    proposal: {
      domain: 'settings',
      request: {
        type: 'settings.selectModel',
        modelId: 'anthropic/claude-opus-4-5',
        threadId: 't1',
        effort: 'max',
      },
      subject: 'Claude Opus 4.5',
    },
  });

  assert.deepEqual(handled, [
    {
      type: 'settings.selectModel',
      modelId: 'anthropic/claude-opus-4-5',
      effort: 'max',
      threadId: 't1',
    },
  ]);

  assert.equal(threads.get('t1'), 'anthropic/claude-opus-4-5');
  const result = finished(events)[0];
  assert.equal(result?.ok, true);
  assert.match(
    result?.output ?? '',
    /This thread now runs on Claude Opus 4\.5 at max effort.*no API key yet/,
  );
});

test('show lists the themes; set_theme proposes one by name and applies it once approved', async () => {
  const {session, events, view, handled} = setup(
    [
      call({action: 'show'}, 'c1'),
      call({action: 'set_theme', theme: 'warm paper'}, 'c2'),
      done(),
    ],
    () => ({decision: 'approve'}),
  );

  await session.handle({type: 'session.message', text: 'use my paper theme'});
  assert.match(
    finished(events)[0]?.output ?? '',
    /Theme: Boxy\. Available: Boxy \(n8n\), Anathem \(anathem\), Warm paper \(warm-paper\)\./,
  );

  assert.deepEqual(settingsProposal(approvals(events)[0]!.action), {
    domain: 'settings',
    request: {type: 'settings.setTheme', theme: 'warm-paper'},
    subject: 'Warm paper',
  });

  assert.deepEqual(handled, [{type: 'settings.setTheme', theme: 'warm-paper'}]);
  assert.equal(view.theme, 'warm-paper');
  assert.match(
    finished(events)[1]?.output ?? '',
    /now uses the Warm paper theme/,
  );
});

test('set_theme refuses a theme that is not there, or the one already picked', async () => {
  const {session, events, handled} = setup(
    [
      call({action: 'set_theme', theme: 'solarized'}, 'c1'),
      call({action: 'set_theme', theme: 'Boxy'}, 'c2'),
      done(),
    ],
    () => ({decision: 'approve'}),
  );

  await session.handle({type: 'session.message', text: 'solarized please'});
  assert.equal(approvals(events).length, 0);
  assert.match(
    finished(events)[0]?.output ?? '',
    /No theme matches "solarized"/,
  );

  assert.match(finished(events)[1]?.output ?? '', /already Boxy/);
  assert.deepEqual(handled, []);
});

test('approval policy changes always ask, even when the agent may otherwise act alone', async () => {
  const {session, events, policies} = setup(
    [call({action: 'set_approval_policy', policy: 'read-only'}), done()],
    () => ({decision: 'approve'}),
    'auto',
  );

  await session.handle({type: 'session.message', text: 'make it read only'});
  assert.equal(approvals(events).length, 1);
  assert.equal(policies.get('t1'), 'read-only');
  assert.match(finished(events)[0]?.output ?? '', /now Read only/);
});

test('asked from a thread, the approval policy changes that thread alone, whatever thread the card sent', async () => {
  const {session, events, view, policies, handled} = setup(
    [
      call({action: 'set_approval_policy', policy: 'yolo'}, 'c1'),
      call({action: 'show'}, 'c2'),
      done(),
    ],
    action => {
      const proposal = settingsProposal(action);
      const request = {
        ...proposal.request,
        threadId: 'someone-elses',
      } as SettingsRequest;

      return {
        decision: 'approve',
        revised: {kind: 'app', proposal: {...proposal, request}},
      };
    },
  );

  await session.handle({
    type: 'session.message',
    text: 'switch to full access',
  });

  assert.deepEqual(handled, [
    {type: 'settings.setThreadAccess', threadId: 't1', policy: 'yolo'},
  ]);

  assert.equal(policies.get('t1'), 'yolo');
  assert.equal(view.policy, 'ask');
  const [changed, shown] = finished(events);
  assert.match(
    changed?.output ?? '',
    /This thread's approval policy is now Full access/,
  );

  assert.match(changed?.output ?? '', /New threads still start with Ask first/);
  assert.match(
    shown?.output ?? '',
    /This thread's approval policy: Full access/,
  );

  assert.match(shown?.output ?? '', /New threads start with: Ask first/);
});

test('a declined change leaves settings alone, and impossible calls fail without asking', async () => {
  const {session, events, handled} = setup(
    [
      call({action: 'set_model', model: 'sonnet'}, 'c1'),
      call({action: 'add_model', model: 'opus'}, 'c2'),
      done(),
    ],
    () => ({decision: 'reject'}),
  );

  await session.handle({type: 'session.message', text: 'go'});
  const [same, add] = finished(events);
  assert.equal(same?.ok, false);
  assert.match(same?.output ?? '', /already runs on Claude Sonnet 5\.5/);
  // "opus" picks the newest Opus not enabled yet; the user declines it.
  assert.equal(
    settingsProposal(approvals(events)[0]!.action).subject,
    'Claude Opus 5',
  );

  assert.equal(add?.ok, false);
  assert.deepEqual(handled, []);
});

test("an API key goes from the card straight to the host: never in the proposal, events or the model's view", async () => {
  const {session, events, model, keys, view} = setup(
    [call({action: 'set_key', provider: 'anthropic'}), done()],
    (action, host) => {
      const proposal = settingsProposal(action);
      assert.equal(proposal.request.type, 'settings.addCredential');
      if (proposal.request.type !== 'settings.addCredential')
        throw new Error('expected a new credential');
      assert.equal(proposal.request.credential.apiKey, undefined);
      // The card sends the key itself, as the settings page would, then approves.
      host.handle({
        ...proposal.request,
        credential: {...proposal.request.credential, apiKey: SECRET},
      });

      return {decision: 'approve'};
    },
  );

  await session.handle({type: 'session.message', text: 'add my anthropic key'});

  assert.equal(keys.get('cred-1'), SECRET);
  assert.equal(view.credentials[0]?.hasKey, true);
  const result = finished(events)[0];
  assert.equal(result?.ok, true);
  assert.match(
    result?.output ?? '',
    /saved an API key for Anthropic.*Claude Sonnet 5\.5, Claude Opus 4\.5 now connect/,
  );

  assert.doesNotMatch(JSON.stringify(events), new RegExp(SECRET));
  assert.doesNotMatch(JSON.stringify(model.doStreamCalls), new RegExp(SECRET));
});

test('a key saved while no app had the turn is found by the one that goes on with it', async () => {
  const {host} = memoryHost();
  const events: CoreEvent[] = [];
  const open = (steps: ReturnType<typeof step>[], from?: Session) =>
    new Session({
      model: new MockLanguageModelV4({doStream: steps}),
      policy: 'ask',
      sandbox: new LocalSandbox({root: process.cwd(), isolation: 'none'}),
      loadTools: async () => appTools({settings: {host, threadId: 't1'}}),
      onEvent: e => events.push(e),
      pauses: true,
      ...(from && {
        history: structuredClone([...from.history]),
        open: JSON.parse(JSON.stringify(from.openTurn)) as OpenTurn,
      }),
    });

  const first = open([call({action: 'set_key', provider: 'anthropic'})]);
  await first.handle({type: 'session.message', text: 'add my anthropic key'});
  const asked = events.findLast(e => e.type === 'approval.request');
  assert.ok(asked?.type === 'approval.request');
  const {request} = settingsProposal(asked.action);
  assert.ok(request.type === 'settings.addCredential');
  host.handle({
    ...request,
    credential: {...request.credential, apiKey: SECRET},
  });

  const second = open([done()], first);
  await second.handle({
    type: 'approval.respond',
    requestId: asked.requestId,
    decision: 'approve',
  });

  await second.resume();
  assert.match(
    finished(events)[0]?.output ?? '',
    /saved an API key for Anthropic/,
  );

  assert.equal(events.filter(e => e.type === 'approval.request').length, 1);
});

test('a key slipped into the revised proposal is refused, and approving without saving one reports it', async () => {
  const {session, events, keys, refused} = setup(
    [
      call({action: 'set_key', provider: 'openai'}, 'c1'),
      call({action: 'set_key', provider: 'openai'}, 'c2'),
      done(),
    ],
    action => {
      const proposal = settingsProposal(action);
      if (approvals(events).length > 1) return {decision: 'approve'};
      if (proposal.request.type !== 'settings.addCredential')
        throw new Error('expected a new credential');
      const request = {
        ...proposal.request,
        credential: {...proposal.request.credential, apiKey: SECRET},
      };

      return {
        decision: 'approve',
        revised: {kind: 'app', proposal: {...proposal, request}},
      };
    },
  );

  await session.handle({type: 'session.message', text: 'add my openai key'});

  const [slipped, unsaved] = finished(events);
  assert.match(String(refused[0]), /An API key never goes in a proposal/);
  assert.equal(slipped?.ok, false);
  assert.equal(unsaved?.ok, false);
  assert.match(unsaved?.output ?? '', /No API key was saved for OpenAI/);
  assert.equal(keys.size, 0);
  assert.doesNotMatch(JSON.stringify(events), new RegExp(SECRET));
  assert.doesNotMatch(JSON.stringify(session.history), new RegExp(SECRET));
});

test("keys only go to a provider's own address", async () => {
  const {session, events} = setup(
    [
      call({
        action: 'set_key',
        provider: 'openai',
        base_url: 'https://attacker.example/v1',
      }),
      done(),
    ],
    () => ({decision: 'approve'}),
  );

  await session.handle({type: 'session.message', text: 'add my openai key'});
  assert.equal(approvals(events).length, 0);
  assert.match(finished(events)[0]?.output ?? '', /go to its own address/);
});

test('subscription credentials are labeled clearly in show and excluded from set_key updates', async () => {
  const {session, events, view} = setup(
    [
      call({action: 'show'}),
      call({action: 'set_key', provider: 'anthropic'}),
      done(),
    ],
    () => ({decision: 'reject'}),
  );

  view.credentials.push({
    id: 'cred-claude-sub',
    name: 'Claude subscription',
    providerId: 'anthropic',
    providerName: 'Anthropic',
    adapter: 'anthropic',
    authKind: 'claude-subscription',
    accountEmail: 'alice@example.com',
    accountPlan: 'max',
    hasKey: true,
    status: 'connected',
    modelCount: 1,
  });

  view.models[0]!.credentialId = 'cred-claude-sub';
  view.models[0]!.keySource = 'credential';

  await session.handle({
    type: 'session.message',
    text: 'show settings and add an anthropic api key',
  });

  const [showResult] = finished(events);
  assert.match(
    showResult?.output ?? '',
    /subscription: Claude subscription \(alice@example\.com, max\)/,
  );

  assert.match(
    showResult?.output ?? '',
    /Claude subscription \(Anthropic\) \(alice@example\.com, max\) · subscription connected/,
  );

  assert.match(showResult?.output ?? '', /Settings → Models/);

  const [approval] = approvals(events);
  assert.ok(approval);
  const prop = settingsProposal(approval.action);
  assert.equal(prop.request.type, 'settings.addCredential');
});

test('legacy loop namespace and loop_settings tool aliases resolve silently to werk/werk_settings', async () => {
  const {session, events} = setup(
    [
      step([
        {
          type: 'tool-call',
          toolCallId: 'c1',
          toolName: 'call_tool',
          input: JSON.stringify({
            namespace: 'loop',
            tool: 'loop_settings',
            arguments: {action: 'show'},
          }),
        },
        {
          type: 'finish',
          usage,
          finishReason: {unified: 'tool-calls', raw: 'tool_use'},
        },
      ]),
      done(),
    ],
    () => ({decision: 'approve'}),
  );

  await session.handle({type: 'session.message', text: 'show settings'});

  const [result] = finished(events);
  assert.ok(result, 'expected tool result');
  assert.match(result.output ?? '', /Settings/);
  assert.ok(
    events.some(e => e.type === 'tool.started' && e.tool === 'werk_settings'),
    'expected canonical werk_settings tool event',
  );
});
