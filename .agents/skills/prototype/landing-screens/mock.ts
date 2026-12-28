// Mock window.n8nWerk for the landing page screenshots: one project with a finished thread, usage and models.
import type {CoreEvent} from '@n8n-werk/protocol';
import type {
  AppSettings,
  SessionInfo,
  UsageReport,
  AppState,
  WorktreeStatus,
} from '@shared/types';

export const variant = document.documentElement.dataset.variant ?? 'chat';

const now = Date.now();
const min = 60_000;
const day = 86_400_000;

const repo = (path: string, branch: string) => ({
  repoRoot: '/Users/sam/code/relay',
  path,
  branch,
  baseBranch: 'main',
  returnBranch: null,
});

let workspace: AppState = {
  activeWorkspaceId: 'relay',
  activeThreadId: 't1',
  activeWorktreeId: null,
  workspaces: [
    {
      id: 'relay',
      name: 'Relay',
      createdAt: now - 30 * day,
      icon: {glyph: 'bot', color: 'pink', background: true},
      sources: [
        {
          id: 'a1',
          kind: 'folder',
          name: 'relay',
          path: '/Users/sam/code/relay',
          problem: null,
        },
      ],
      worktrees: [
        {
          id: 'w1',
          origin: 'created',
          createdAt: now - 3 * day,
          problem: null,
          repos: [repo('/tmp/r1', 'webhook-retries')],
        },
        {
          id: 'w2',
          origin: 'created',
          createdAt: now - 2 * day,
          problem: null,
          repos: [repo('/tmp/r2', 'rate-limits')],
        },
      ],
    },
    {
      id: 'site',
      name: 'Docs site',
      createdAt: now - 20 * day,
      icon: {glyph: 'package', color: 'gray'},
      sources: [
        {
          id: 'a2',
          kind: 'folder',
          name: 'docs',
          path: '/Users/sam/code/docs',
          problem: null,
        },
      ],
      worktrees: [],
    },
  ],
  threads: [
    thread('t1', 'relay', null, 'Retry failed webhook deliveries', 2 * min),
    thread('t2', 'relay', null, 'Explain the queue worker', 3 * 3600_000),
    thread('t3', 'relay', 'w1', 'Backoff with jitter', day, true),
    thread('t4', 'relay', 'w2', 'Per-tenant rate limits', 2 * day),
    thread('t5', 'site', null, 'Fix broken links in guides', 3 * day),
  ],
};

function thread(
  id: string,
  workspaceId: string,
  worktreeId: string | null,
  title: string,
  ago: number,
  unread = false,
) {
  return {
    id,
    workspaceId,
    worktreeId,
    branch: null,
    title,
    createdAt: now - ago - day,
    updatedAt: now - ago,
    status: 'idle' as const,
    archivedAt: null,
    unread,
  };
}

const model = (
  id: string,
  name: string,
  providerId: string,
  providerName: string,
  adapter: 'anthropic' | 'openai' | 'openai-compatible',
  extra: Partial<AppSettings['models'][number]> = {},
) => ({
  id,
  name,
  providerId,
  providerName,
  modelId: id,
  source: 'catalog' as const,
  adapter,
  contextWindow: 200_000,
  reasoning: {via: 'effort' as const, levels: ['low', 'medium', 'high']},
  effort: 'medium',
  credentialId: null,
  keySource: 'credential' as const,
  ...extra,
});

const settings: AppSettings = {
  policy: 'auto',
  network: 'git',
  credentials: [
    {
      id: 'c1',
      name: 'Anthropic',
      providerId: 'anthropic',
      providerName: 'Anthropic',
      adapter: 'anthropic',
      hasKey: true,
      modelCount: 2,
    },
    {
      id: 'c2',
      name: 'OpenAI',
      providerId: 'openai',
      providerName: 'OpenAI',
      adapter: 'openai',
      hasKey: true,
      modelCount: 1,
    },
    {
      id: 'c3',
      name: 'OpenRouter',
      providerId: 'openrouter',
      providerName: 'OpenRouter',
      adapter: 'openai-compatible',
      hasKey: true,
      modelCount: 1,
    },
    {
      id: 'c4',
      name: 'Ollama',
      providerId: 'custom',
      providerName: 'Custom',
      adapter: 'openai-compatible',
      baseURL: 'http://localhost:11434/v1',
      hasKey: true,
      modelCount: 1,
    },
  ],
  models: [
    model(
      'claude-opus-4-5',
      'Claude Opus 4.5',
      'anthropic',
      'Anthropic',
      'anthropic',
      {credentialId: 'c1'},
    ),
    model(
      'claude-sonnet-4-5',
      'Claude Sonnet 4.5',
      'anthropic',
      'Anthropic',
      'anthropic',
      {credentialId: 'c1'},
    ),
    model('gpt-5.1-codex', 'GPT-5.1 Codex', 'openai', 'OpenAI', 'openai', {
      credentialId: 'c2',
      contextWindow: 400_000,
    }),
    model(
      'moonshotai/kimi-k2',
      'Kimi K2',
      'openrouter',
      'OpenRouter',
      'openai-compatible',
      {
        credentialId: 'c3',
        reasoning: null,
        effort: null,
        contextWindow: 131_072,
      },
    ),
    model(
      'qwen3-coder:30b',
      'Qwen3 Coder 30B',
      'custom',
      'Ollama',
      'openai-compatible',
      {
        source: 'custom',
        credentialId: 'c4',
        baseURL: 'http://localhost:11434/v1',
        reasoning: null,
        effort: null,
        contextWindow: 262_144,
      },
    ),
  ],
  defaultModelId: 'claude-opus-4-5',
  smallModelId: 'claude-sonnet-4-5',
  subagentModelId: 'claude-sonnet-4-5',
  observerModelId: null,
  decisionModelId: null,
  voiceModelId: null,
  voiceName: null,
  voiceSpokenReplies: false,
  voiceInputMode: 'live',
};

let seq = 0;
const ev = (e: Record<string, unknown>) =>
  ({sessionId: 't1', seq: seq++, ...e}) as CoreEvent;

const step = (input: number, output: number, cacheRead: number) => ({
  inputTokens: input,
  outputTokens: output,
  cacheReadTokens: cacheRead,
  cacheWriteTokens: 0,
});

const breakdown = (conversation: number) => ({
  system: 3_100,
  tools: 6_400,
  rules: 1_200,
  skills: 400,
  mcp: 2_300,
  mcpServers: {github: 1_500, linear: 800},
  conversation,
});

const transcript: CoreEvent[] = [
  ev({
    type: 'turn.started',
    at: now - 6 * min,
    text: 'Webhook deliveries that fail are dropped. Retry them with backoff, and give up after a few attempts.',
  }),
  ev({
    type: 'assistant.delta',
    text: "I'll find where deliveries are sent and how failures are handled today.",
  }),
  ev({
    type: 'tool.started',
    callId: 'c1',
    tool: 'search',
    input: {pattern: 'deliverWebhook', path: 'src'},
  }),
  ev({
    type: 'tool.finished',
    callId: 'c1',
    ok: true,
    summary: '6 matches',
    output: 'src/webhooks/deliver.ts:14',
  }),
  ev({
    type: 'context.updated',
    contextTokens: 18_400,
    breakdown: breakdown(5_000),
    step: step(18_400, 220, 12_000),
  }),
  ev({
    type: 'tool.started',
    callId: 'c2',
    tool: 'spawn_agent',
    input: {
      agent: 'explore',
      description: 'Map the queue worker and its retries',
      task: '…',
    },
  }),
  ev({
    type: 'agent.started',
    callId: 'c2',
    agentId: 'ag1',
    agent: 'explore',
    description: 'Map the queue worker and its retries',
    task: 'Find how jobs are enqueued and retried in src/queue.',
    model: 'Claude Sonnet 4.5',
  }),
  ev({
    type: 'agent.tool',
    callId: 'c2',
    agentId: 'ag1',
    toolCallId: 'x1',
    tool: 'read_file',
    subject: 'src/queue/worker.ts',
    status: 'ok',
  }),
  ev({
    type: 'agent.tool',
    callId: 'c2',
    agentId: 'ag1',
    toolCallId: 'x2',
    tool: 'search',
    subject: 'attempts',
    status: 'ok',
  }),
  ev({
    type: 'agent.step',
    callId: 'c2',
    agentId: 'ag1',
    step: step(22_000, 900, 15_000),
  }),
  ev({
    type: 'agent.finished',
    callId: 'c2',
    agentId: 'ag1',
    status: 'completed',
    usage: {inputTokens: 22_000, outputTokens: 900},
    durationMs: 19_000,
  }),
  ev({
    type: 'tool.finished',
    callId: 'c2',
    ok: true,
    summary: 'Report ready',
    output: '…',
  }),
  ev({
    type: 'tool.started',
    callId: 'c3',
    tool: 'edit_file',
    input: {path: 'src/webhooks/deliver.ts'},
  }),
  ev({
    type: 'tool.finished',
    callId: 'c3',
    ok: true,
    summary: '+38 −6',
    output: 'ok',
  }),
  ev({
    type: 'tool.started',
    callId: 'c4',
    tool: 'run_command',
    input: {command: 'pnpm test webhooks'},
  }),
  ev({
    type: 'tool.finished',
    callId: 'c4',
    ok: true,
    summary: 'exit 0',
    output: '14 passed',
  }),
  ev({
    type: 'context.updated',
    contextTokens: 31_800,
    breakdown: breakdown(18_400),
    step: step(31_800, 1_900, 27_000),
  }),
  ev({
    type: 'assistant.delta',
    text:
      '\n\nFailed deliveries now go back on the queue instead of being dropped.\n\n' +
      '- **Backoff** doubles from 30 seconds, with jitter, up to 1 hour.\n' +
      '- **Give up** after 6 attempts; the delivery is marked `failed` and shows in the dashboard.\n' +
      '- **Idempotency**: each retry sends the same `Webhook-Id`, so receivers can drop duplicates.\n\n' +
      'Tests pass (14). Want me to add a manual *Retry now* button too?',
  }),
  ev({
    type: 'turn.finished',
    status: 'completed',
    usage: {inputTokens: 72_200, outputTokens: 3_020},
    durationMs: 64_000,
  }),
];

// A thread in a worktree, paused on a risky command that the auto policy still asks about.
let seq3 = 0;
const ev3 = (e: Record<string, unknown>) =>
  ({sessionId: 't3', seq: seq3++, ...e}) as CoreEvent;

const approval: CoreEvent[] = [
  ev3({
    type: 'turn.started',
    at: now - 3 * min,
    text: 'Add jitter to the retry backoff, then push the branch so I can open a PR.',
  }),
  ev3({
    type: 'assistant.delta',
    text: "I'll add full jitter to the delay and cover it with a test.",
  }),
  ev3({
    type: 'tool.started',
    callId: 'd1',
    tool: 'read_file',
    input: {path: 'src/webhooks/backoff.ts'},
  }),
  ev3({
    type: 'tool.finished',
    callId: 'd1',
    ok: true,
    summary: '41 lines',
    output: '…',
  }),
  ev3({
    type: 'tool.started',
    callId: 'd2',
    tool: 'edit_file',
    input: {path: 'src/webhooks/backoff.ts'},
  }),
  ev3({
    type: 'tool.finished',
    callId: 'd2',
    ok: true,
    summary: '+9 −3',
    output: 'ok',
  }),
  ev3({
    type: 'tool.started',
    callId: 'd3',
    tool: 'run_command',
    input: {command: 'pnpm test backoff'},
  }),
  ev3({
    type: 'tool.finished',
    callId: 'd3',
    ok: true,
    summary: 'exit 0',
    output: '6 passed',
  }),
  ev3({
    type: 'context.updated',
    contextTokens: 21_000,
    breakdown: breakdown(7_600),
    step: step(21_000, 700, 15_000),
  }),
  ev3({
    type: 'assistant.delta',
    text: '\n\nTests pass. The delay is now a random value between zero and the capped exponential step. Pushing the branch next.',
  }),
  ev3({
    type: 'tool.started',
    callId: 'd4',
    tool: 'run_command',
    input: {command: 'git push -u origin webhook-retries'},
  }),
  ev3({
    type: 'approval.request',
    requestId: 'r1',
    callId: 'd4',
    action: {
      kind: 'exec',
      command: 'git push -u origin webhook-retries',
      reason: 'Push the branch so you can open a pull request.',
    },
  }),
];

const session = (
  threadId: string | null,
  workspaceId = 'relay',
): SessionInfo => ({
  workspaceId,
  threadId,
  modelLabel: 'Claude Opus 4.5 · Medium',
  modelId: 'claude-opus-4-5',
  contextWindow: 200_000,
  pricing: {
    modelName: 'Claude Opus 4.5',
    input: 5,
    output: 25,
    cacheRead: 0.5,
    cacheWrite: 6.25,
  },
  sandbox: 'seatbelt',
  error: null,
  errorSource: null,
  events: threadId === 't1' ? transcript : threadId === 't3' ? approval : [],
  queued: [],
});

if (variant === 'approval') {
  workspace = {
    ...workspace,
    activeThreadId: 't3',
    threads: workspace.threads.map(t =>
      t.id === 't3' ? {...t, status: 'waiting' as const, unread: false} : t,
    ),
  };
}

let current = session(workspace.activeThreadId);

const branch = {
  dirty: 0,
  ahead: 0,
  behind: 0,
  missing: false,
  conflicts: 0,
  unfinished: false,
};

const status: WorktreeStatus = {
  git: true,
  branch: 'main',
  defaultBranch: 'main',
  current: {...branch, dirty: 3},
  worktrees: {w1: {...branch, ahead: 2}, w2: branch},
  showing: null,
};

// Two weeks of spend over four threads, so the chart has some shape.
const usageDay = (offset: number) => {
  const d = new Date(now - offset * day);

  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

const spend = [
  0.6, 1.4, 0.9, 2.2, 0.3, 0.1, 1.8, 2.6, 1.2, 3.1, 2.4, 0.5, 1.9, 2.8,
];

const usage: UsageReport = {
  entries: spend.flatMap((m, i) =>
    ['t1', 't2', 't3', 't4'].map((threadId, j) => ({
      day: usageDay(spend.length - 1 - i),
      threadId,
      workspaceId: 'relay',
      calls: 12 + j * 3,
      approximate: false,
      usage: {
        inputTokens: Math.round(m * (0.5 - j * 0.1) * 1e6),
        outputTokens: Math.round(m * (0.5 - j * 0.1) * 2e4),
        cacheReadTokens: Math.round(m * (0.5 - j * 0.1) * 6e5),
        cacheWriteTokens: 0,
      },
    })),
  ),
  pricing: {
    t1: {modelName: 'Claude Opus 4.5', input: 5, output: 25, cacheRead: 0.5},
    t2: {modelName: 'Claude Sonnet 4.5', input: 3, output: 15, cacheRead: 0.3},
    t3: {modelName: 'GPT-5.1 Codex', input: 1.25, output: 10, cacheRead: 0.125},
    t4: {modelName: 'Claude Opus 4.5', input: 5, output: 25, cacheRead: 0.5},
  },
};

const listeners: Record<string, Set<(v: unknown) => void>> = {};

const push = (name: string, value: unknown) => {
  for (const fn of listeners[name] ?? []) fn(value);
};

const later = <T>(v: T) => new Promise<T>(r => setTimeout(() => r(v), 60));

const show = (threadId: string | null, projectId: string) => {
  workspace = {
    ...workspace,
    activeWorkspaceId: projectId,
    activeThreadId: threadId,
  };

  current = session(threadId, projectId);
  push('onAppStateChanged', workspace);
  push('onSessionChanged', current);
};

const api: Record<string, unknown> = {
  platform: 'darwin',
  getSettings: () => later(settings),
  getAppState: () => later(workspace),
  getSession: () => later(current),
  getUsage: () => later(usage),
  getUsageHourly: () => later({entries: []}),
  getWorktreeStatus: () => later(status),
  getTabs: () => later([]),
  getConflicts: () => later({checkouts: []}),
  getProviders: () =>
    later([
      {id: 'anthropic', name: 'Anthropic', adapter: 'anthropic'},
      {id: 'openai', name: 'OpenAI', adapter: 'openai'},
      {id: 'openrouter', name: 'OpenRouter', adapter: 'openai-compatible'},
    ]),
  getCatalog: () => later([]),
  refreshCatalog: () => later([]),
  getThreadContext: () =>
    later({
      system:
        "You are Boxy, an agent that gets work done for the user: in their files and code, in the services they've connected, and in the browser.\n\n# How to work\n- Look before you act…",
      tools: [
        'read_file',
        'search',
        'edit_file',
        'run_command',
        'spawn_agent',
        'load_skill',
      ].map(name => ({
        name,
        description: `${name.replace('_', ' ')} in the workspace.`,
        schema: {type: 'object'},
      })),
      messages: [
        {
          role: 'user',
          content:
            transcript[0] && 'text' in transcript[0] ? transcript[0].text : '',
        },
        {
          role: 'assistant',
          content: [
            {
              type: 'text',
              text: "I'll find where deliveries are sent and how failures are handled today.",
            },
            {
              type: 'tool-call',
              toolCallId: 'c1',
              toolName: 'search',
              input: {pattern: 'deliverWebhook', path: 'src'},
            },
          ],
        },
        {
          role: 'tool',
          content: [
            {
              type: 'tool-result',
              toolCallId: 'c1',
              toolName: 'search',
              output: {
                type: 'text',
                value:
                  'src/webhooks/deliver.ts:14: export async function deliverWebhook(',
              },
            },
          ],
        },
        {
          role: 'assistant',
          content: [
            {
              type: 'tool-call',
              toolCallId: 'c4',
              toolName: 'run_command',
              input: {command: 'pnpm test webhooks'},
            },
          ],
        },
        {
          role: 'tool',
          content: [
            {
              type: 'tool-result',
              toolCallId: 'c4',
              toolName: 'run_command',
              output: {type: 'text', value: '✓ 14 passed (1.2s)\nexit 0'},
            },
          ],
        },
      ],
      usage: [
        [
          step(18_400, 220, 12_000),
          step(24_100, 640, 18_000),
          step(31_800, 1_900, 27_000),
        ],
      ],
      pricing: {
        modelName: 'Claude Opus 4.5',
        input: 5,
        output: 25,
        cacheRead: 0.5,
        cacheWrite: 6.25,
      },
    }),
  mcp: () => later({servers: []}),
  openThread: (id: string) => {
    const t = workspace.threads.find(x => x.id === id);
    show(id, t?.workspaceId ?? 'relay');

    return later(undefined);
  },
  newThread: (projectId: string) => {
    show(null, projectId);

    return later(undefined);
  },
};

(window as unknown as {n8nWerk: unknown}).n8nWerk = new Proxy(api, {
  get(target, name: string) {
    if (name in target) return target[name];

    // Subscriptions: keep the listener so the mock can push, and hand back an unsubscribe.
    if (name.startsWith('on')) {
      return (fn: (v: unknown) => void) => {
        listeners[name] ??= new Set();
        listeners[name].add(fn);

        return () => listeners[name]?.delete(fn);
      };
    }

    return () =>
      Promise.reject(new Error(`${name} isn't mocked in the preview`));
  },
});

localStorage.clear();
