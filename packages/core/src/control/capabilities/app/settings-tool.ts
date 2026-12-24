import {
  AdapterId,
  APPROVAL_POLICIES,
  ApprovalPolicy,
  ContextLimit,
  type CredentialSummary,
  carriesApiKey,
  type ModelSummary,
  NETWORK_ACCESS,
  NetworkAccess,
  SettingsRequest,
  type SettingsView,
} from '@n8n-werk/protocol';
import {z} from 'zod';

import {
  baseURLProblem,
  type Catalog,
  type CatalogModel,
  listProviders,
  type ProviderInfo,
} from '../../../intelligence/models/catalog.ts';
import {DEFAULT_MODELS} from '../../../intelligence/models/model-config.ts';
import {plural} from '../../../shared/units.ts';
import {type ActionNeeds, appActionTool} from '../tools/action-tool.ts';
import {fail, ok, type ToolResult} from '../tools/define-tool.ts';
import type {Approved, ProposalOf} from './app-tool.ts';
import {norm, pick} from './pick.ts';

/** Per-thread settings snapshot beyond model and approval policy. */
interface ThreadSettingsSnapshot {
  network: NetworkAccess;
  effort?: string;
  contextLimit?: number | null;
  subagentModelId?: string | null;
  subagentEffort?: string | null;
}

/** Where the host keeps settings; the tool reads and changes them only through it. */
export interface SettingsHost {
  /** The settings as clients see them. */
  view(): SettingsView;
  /** The model a thread runs on, or the one new threads start with when null. */
  modelFor(threadId: string | null): string | null;
  /** The approval policy a thread runs with, or the one new threads start with when null. */
  policyFor(threadId: string | null): ApprovalPolicy;
  /** Per-thread settings (network, effort, context limit, subagent model/effort), or null outside a thread. */
  threadSettingsFor?(threadId: string | null): ThreadSettingsSnapshot | null;
  /** The providers and models that can be added. */
  catalog(): Catalog;
  /** The user's own themes, from `~/.n8n-werk/themes`; n8n's built-in one isn't listed. */
  themes(): {id: string; name: string}[];
  /** Applies a change: the same request the host's own settings UI sends. */
  handle(req: SettingsRequest): unknown;
}

export interface SettingsAppToolOptions {
  host: SettingsHost;
  /** The session's thread, which set_model switches; null when it has none. */
  threadId: string | null;
}

const ACTIONS = [
  'show',
  'catalog',
  'set_model',
  'set_effort',
  'set_approval_policy',
  'set_network',
  'set_context_limit',
  'set_subagent_model',
  'set_subagent_effort',
  'add_model',
  'remove_model',
  'set_key',
  'remove_key',
  'set_theme',
] as const;

const Input = z.object({
  action: z.enum(ACTIONS),
  model: z
    .string()
    .nullable()
    .optional()
    .describe(
      "set_model, set_effort, remove_model, set_subagent_model: an enabled model, by name or id, e.g. 'Claude Opus 4.5' (set_subagent_model accepts null or 'default' to use the app default). add_model: a catalog model, by name or id.",
    ),
  provider: z
    .string()
    .optional()
    .describe(
      "catalog, add_model, set_key, remove_key: a provider by name or id, e.g. anthropic or OpenAI. set_key: 'custom' for any other OpenAI-compatible endpoint.",
    ),
  effort: z
    .string()
    .nullable()
    .optional()
    .describe(
      "set_model, set_effort, set_subagent_effort: a reasoning level the model offers, e.g. low, high or max (set_subagent_effort accepts null or 'default' to use the subagent model's default).",
    ),
  policy: ApprovalPolicy.optional().describe(
    "set_approval_policy: 'read-only' (never changes files), 'ask' (asks before every edit and command) 'auto' (only asks for risky commands) or 'yolo' (never asks, risky commands included).",
  ),
  network: NetworkAccess.optional().describe(
    "set_network: this thread's internet access: 'off' (Blocked), 'git' (Git and web only; blocked in the Linux sandbox), or 'full' (Allowed).",
  ),
  context_limit: ContextLimit.nullable()
    .optional()
    .describe(
      "set_context_limit: caps this thread's context window in tokens (at least 1000, up to the model's window), or null to reset to the model's setting.",
    ),
  name: z
    .string()
    .optional()
    .describe(
      "add_model with model_id: its display name. set_key: a custom endpoint's name.",
    ),
  model_id: z
    .string()
    .optional()
    .describe(
      "add_model: the id an endpoint expects, for a custom model that isn't in the catalog.",
    ),
  context_window: z
    .number()
    .int()
    .optional()
    .describe('add_model with model_id: its context window in tokens.'),
  reasoning_levels: z
    .array(z.string())
    .optional()
    .describe(
      'add_model with model_id: the reasoning levels it accepts, lowest first. Omit for none.',
    ),
  credential: z
    .string()
    .optional()
    .describe(
      'add_model with model_id: the saved credential it connects with, by name. remove_key: which one, when a provider has several.',
    ),
  base_url: z
    .string()
    .optional()
    .describe(
      "set_key for 'custom', or a provider without a fixed address: its endpoint, e.g. https://api.example.com/v1.",
    ),
  api_type: AdapterId.optional().describe(
    "set_key for 'custom': the API it speaks; openai-compatible by default.",
  ),
  theme: z
    .string()
    .optional()
    .describe(
      "set_theme: 'Boxy', or one of the user's themes by name or folder name.",
    ),
});

type Input = z.infer<typeof Input>;

const NEEDS: ActionNeeds<Input> = {
  set_model: [{field: 'model', as: 'the model'}],
  set_effort: [{field: 'effort', as: 'the effort'}],
  set_approval_policy: [{field: 'policy', as: 'the policy'}],
  set_network: [{field: 'network', as: 'the internet access level'}],
  remove_model: [{field: 'model', as: 'the model'}],
  set_key: [
    {field: 'provider', as: "the provider, or 'custom' for any other endpoint"},
  ],
  set_theme: [{field: 'theme', as: 'the theme'}],
};

const BUILT_IN_THEME = {id: 'n8n', name: 'Boxy'};

const DESCRIPTION = `Manages Boxy's settings, the app you run in, the way the user would on its settings page: the model this thread runs on, reasoning effort, the approval policy, internet access, context limit, subagent model/effort, enabled models, API keys and the app's theme. Use it whenever the user wants to check or change any of these; never edit Boxy's settings files yourself.
- show: the approval policy, this thread's model, internet access, context limit, subagent settings, the enabled models, the saved credentials (API keys and subscriptions) and the themes. catalog: models a provider offers. These run right away.
- set_model, set_effort, set_approval_policy, set_network, set_context_limit, set_subagent_model, set_subagent_effort, add_model, remove_model, set_key, remove_key, set_theme: shown to the user as a card they approve or decline. You get the outcome once they answer.
set_model switches this thread, and new threads, to an enabled model; a model from the catalog needs add_model first. add_model with model_id adds a custom model for an endpoint saved with set_key.
API keys: never ask the user to paste a key into the chat, and never put one in a call. set_key shows a card where the user types it; it's saved encrypted on this computer and you only learn that it was saved.
Subscriptions (Claude / ChatGPT): connected and reconnected by the user in Settings → Models, not via set_key.
Each thread keeps the model, effort, approval policy, internet access, context limit, and subagent settings it started with. set_model, set_approval_policy, set_network, set_context_limit, set_subagent_model, set_subagent_effort, and set_effort for this thread's model change this thread alone; set_effort for another model changes what new threads start with, and so does set_approval_policy when there's no thread. The user sets what new threads start with in Settings.
Themes: Boxy is built in; the user's own are folders in ~/.boxy/themes, each with a theme.css that overrides Boxy's CSS colour variables (the example folder there shows which). To make one, write its theme.css there, then set_theme to it: it shows up within a second.`;

type Proposal = ProposalOf<'settings'>;

function proposal(request: SettingsRequest, subject: string): Proposal {
  const parsed = SettingsRequest.safeParse(request);
  if (!parsed.success) throw new Error(parsed.error.issues[0]!.message);

  return {domain: 'settings', request: parsed.data, subject};
}

function level(m: ModelSummary, effort: string): string {
  if (!m.reasoning)
    throw new Error(`${m.name} has no reasoning effort to set.`);
  const found = m.reasoning.levels.find(l => norm(l) === norm(effort));
  if (!found)
    throw new Error(
      `${m.name} offers ${m.reasoning.levels.join(', ')} effort.`,
    );

  return found;
}

export function settingsAppTool(opts: SettingsAppToolOptions) {
  const {host, threadId} = opts;
  /** The credentials that existed when a key was proposed, to find the one the user then saved. */
  const credentialsBefore = new WeakMap<object, string[]>();

  const providers = () => listProviders(host.catalog());
  const findProvider = (query: string): ProviderInfo =>
    pick(providers(), query, p => [p.name, p.id], 'provider');

  const findModel = (view: SettingsView, query: string): ModelSummary => {
    const activeId = host.modelFor(threadId);

    return pick(
      view.models,
      query,
      m => [m.name, m.id, m.modelId, `${m.providerId}/${m.modelId}`],
      'enabled model',
      [
        m => norm(m.id) === norm(query),
        m => m.id === activeId,
        m =>
          !m.id.startsWith('claude-subscription/') &&
          !m.id.startsWith('chatgpt-subscription/'),
      ],
    );
  };

  const currentModel = (view: SettingsView) =>
    view.models.find(m => m.id === host.modelFor(threadId));

  function findCredential(view: SettingsView, input: Input): CredentialSummary {
    const query = input.credential ?? input.provider;
    if (!query)
      throw new Error(`${input.action} needs the provider or credential.`);

    return pick(
      view.credentials,
      query,
      c => [c.name, c.providerId, c.providerName],
      'saved API key',
    );
  }

  function catalogModel(
    view: SettingsView,
    input: Input,
  ): {provider: ProviderInfo; model: CatalogModel} {
    if (!input.model)
      throw new Error(
        'add_model needs the model, or model_id for a custom one.',
      );
    const catalog = host.catalog();
    const ids = input.provider
      ? [findProvider(input.provider).id]
      : [
          ...new Set([
            ...Object.keys(DEFAULT_MODELS),
            ...view.credentials.map(c => c.providerId),
          ]),
        ];

    const candidates = ids.flatMap(id =>
      (catalog[id]?.models ?? []).map(model => ({id, model})),
    );

    const q = norm(input.model);
    const exact = candidates.filter(
      ({model: m}) => norm(m.id) === q || norm(m.name) === q,
    );

    const partial = candidates.filter(
      ({model: m}) => norm(m.id).includes(q) || norm(m.name).includes(q),
    );

    // "Opus" most likely means the newest one; the card shows which it is before anything changes.
    const found = (exact.length > 0 ? exact : partial).sort((a, b) =>
      b.model.releaseDate.localeCompare(a.model.releaseDate),
    )[0];

    if (!found) {
      throw new Error(
        `No model matching "${input.model}" from ${ids.join(', ')}. Use catalog to see what a provider offers.`,
      );
    }

    return {
      provider: providers().find(p => p.id === found.id)!,
      model: found.model,
    };
  }

  function proposeFor(input: Input): Proposal | null {
    const view = host.view();

    switch (input.action) {
      case 'show':
      case 'catalog':
        return null;

      case 'set_model': {
        if (!input.model) throw new Error('Say which model to switch to.');
        const m = findModel(view, input.model);
        const effort = input.effort ? level(m, input.effort) : undefined;
        const changesEffort = effort !== undefined && effort !== m.effort;
        if (m.id === currentModel(view)?.id && !changesEffort)
          throw new Error(`This thread already runs on ${m.name}.`);

        return proposal(
          {
            type: 'settings.selectModel',
            modelId: m.id,
            ...(threadId ? {threadId} : {}),
            ...(changesEffort ? {effort} : {}),
          },
          m.name,
        );
      }

      case 'set_effort': {
        if (!input.effort) throw new Error('Say which effort level to set.');
        const m = input.model
          ? findModel(view, input.model)
          : currentModel(view);

        if (!m) throw new Error('No model is enabled yet.');
        const effort = level(m, input.effort);

        // This thread's own model: the effort is this thread's, which keeps its own apart from the model's.
        if (threadId && m.id === currentModel(view)?.id)
          return proposal(
            {type: 'settings.selectModel', modelId: m.id, threadId, effort},
            m.name,
          );

        if (effort === m.effort)
          throw new Error(`${m.name} already uses ${effort} effort.`);

        return proposal(
          {type: 'settings.updateModel', modelId: m.id, update: {effort}},
          m.name,
        );
      }

      case 'set_approval_policy': {
        const policy = input.policy!;

        if (policy === host.policyFor(threadId)) {
          throw new Error(
            `${threadId ? "This thread's" : 'The'} approval policy is already ${APPROVAL_POLICIES[policy].label}.`,
          );
        }

        // In a thread, the policy is that thread's own; the default for new threads stays as the user set it.
        return proposal(
          threadId
            ? {type: 'settings.setThreadAccess', threadId, policy}
            : {type: 'settings.setPolicy', policy},
          APPROVAL_POLICIES[policy].label,
        );
      }

      case 'set_network': {
        if (!threadId) throw new Error('There is no thread to change.');
        const network = input.network!;
        const current = host.threadSettingsFor?.(threadId);
        if (current?.network === network)
          throw new Error(
            `This thread's internet access is already ${NETWORK_ACCESS[network].label}.`,
          );

        return proposal(
          {type: 'settings.setThreadAccess', threadId, network},
          NETWORK_ACCESS[network].label,
        );
      }

      case 'set_context_limit': {
        if (!threadId) throw new Error('There is no thread to change.');
        if (input.context_limit === undefined)
          throw new Error(
            'Pass context_limit (tokens, or null to reset to the model setting).',
          );
        const current = host.threadSettingsFor?.(threadId);
        const curLimit = current?.contextLimit ?? null;
        if (curLimit === input.context_limit)
          throw new Error(
            input.context_limit === null
              ? "This thread already uses its model's context window."
              : `This thread's context window is already capped at ${input.context_limit.toLocaleString('en-US')} tokens.`,
          );
        const m = currentModel(view);
        if (
          input.context_limit !== null &&
          m &&
          input.context_limit > m.contextWindow
        )
          throw new Error(
            `Context limit (${input.context_limit.toLocaleString('en-US')}) can't exceed ${m.name}'s window (${m.contextWindow.toLocaleString('en-US')} tokens).`,
          );

        return proposal(
          {
            type: 'settings.setThreadContext',
            threadId,
            contextLimit: input.context_limit,
          },
          input.context_limit === null
            ? "model's setting"
            : `${input.context_limit.toLocaleString('en-US')} tokens`,
        );
      }

      case 'set_subagent_model': {
        if (!threadId) throw new Error('There is no thread to change.');
        if (input.model === undefined)
          throw new Error(
            "Pass model (an enabled model name/id, or null/'default' to use the app default).",
          );
        const current = host.threadSettingsFor?.(threadId);

        if (input.model === null || norm(input.model) === 'default') {
          if (current && !current.subagentModelId)
            throw new Error(
              "This thread's subagents already use the app's default model.",
            );

          return proposal(
            {type: 'settings.setThreadSubagentModel', threadId, modelId: null},
            'App default',
          );
        }

        const m = findModel(view, input.model);
        if (current?.subagentModelId === m.id)
          throw new Error(`This thread's subagents already run on ${m.name}.`);

        return proposal(
          {type: 'settings.setThreadSubagentModel', threadId, modelId: m.id},
          m.name,
        );
      }

      case 'set_subagent_effort': {
        if (!threadId) throw new Error('There is no thread to change.');
        if (input.effort === undefined)
          throw new Error(
            "Pass effort (a reasoning level, or null/'default' to use the subagent model's default).",
          );
        const current = host.threadSettingsFor?.(threadId);

        if (input.effort === null || norm(input.effort) === 'default') {
          if (current && !current.subagentEffort)
            throw new Error(
              "This thread's subagents already use their model's default effort.",
            );

          return proposal(
            {type: 'settings.setThreadSubagentEffort', threadId, effort: null},
            'Model default',
          );
        }

        const subModelId = current?.subagentModelId ?? view.subagentModelId;
        const subModel = subModelId
          ? view.models.find(m => m.id === subModelId)
          : undefined;

        const effort = subModel
          ? level(subModel, input.effort)
          : input.effort.trim();

        if (!effort) throw new Error('Say which effort level to set.');
        if (current?.subagentEffort === effort)
          throw new Error(
            `This thread's subagents already run at ${effort} effort.`,
          );

        return proposal(
          {type: 'settings.setThreadSubagentEffort', threadId, effort},
          effort,
        );
      }

      case 'add_model': {
        if (input.model_id) {
          if (!input.context_window)
            throw new Error('A custom model needs its context_window.');
          const query = input.credential ?? input.provider;
          const credentials = view.credentials.filter(
            c => c.providerId === 'custom',
          );

          const c = query
            ? findCredential(view, input)
            : credentials.length === 1
              ? credentials[0]!
              : undefined;

          if (!c)
            throw new Error(
              'Say which saved credential the custom model connects with, or save one with set_key.',
            );
          const name = input.name?.trim() || input.model_id;

          return proposal(
            {
              type: 'settings.addModels',
              models: [
                {
                  kind: 'custom',
                  name,
                  modelId: input.model_id,
                  credentialId: c.id,
                  contextWindow: input.context_window,
                  reasoning: input.reasoning_levels ?? [],
                },
              ],
            },
            name,
          );
        }

        const {provider, model} = catalogModel(view, input);
        const enabled = view.models.find(
          m => m.id === `${provider.id}/${model.id}`,
        );

        if (enabled)
          throw new Error(
            `${enabled.name} is already enabled; use set_model to switch to it.`,
          );

        return proposal(
          {
            type: 'settings.addModels',
            models: [
              {kind: 'catalog', providerId: provider.id, modelId: model.id},
            ],
          },
          model.name,
        );
      }

      case 'remove_model': {
        if (!input.model) throw new Error('Say which model to remove.');
        const m = findModel(view, input.model);

        return proposal({type: 'settings.removeModel', modelId: m.id}, m.name);
      }

      case 'set_key': {
        const custom = norm(input.provider!) === 'custom';
        const provider = custom ? undefined : findProvider(input.provider!);
        const existing = view.credentials.filter(c => {
          if (isSubscriptionCredential(c)) return false;

          return provider
            ? c.providerId === provider.id
            : input.name && norm(c.name) === norm(input.name);
        });

        if (existing.length > 0) {
          const c = pick(
            existing,
            input.credential ?? input.name ?? '',
            c => [c.name],
            'saved API key',
          );

          if (input.base_url)
            throw new Error(
              `To change where ${c.name} connects, the user edits it in Settings.`,
            );

          return proposal(
            {type: 'settings.updateCredential', credentialId: c.id, update: {}},
            c.name,
          );
        }

        // A key only goes where its provider lives, unless the provider has no fixed address.
        const needsURL =
          custom ||
          (provider?.adapter === 'openai-compatible' && !provider.baseURL);

        if (input.base_url && !needsURL) {
          throw new Error(
            `Keys for ${provider!.name} go to its own address; the user can change that in Settings.`,
          );
        }

        if (needsURL && !input.base_url)
          throw new Error('This endpoint needs a base_url.');
        const problem = input.base_url ? baseURLProblem(input.base_url) : null;
        if (problem) throw new Error(problem);
        const name = input.name?.trim() || provider?.name || 'Custom endpoint';

        return proposal(
          {
            type: 'settings.addCredential',
            credential: {
              name,
              providerId: provider?.id ?? 'custom',
              ...(custom
                ? {adapter: input.api_type ?? 'openai-compatible'}
                : {}),
              ...(input.base_url ? {baseURL: input.base_url} : {}),
            },
          },
          provider?.name ?? name,
        );
      }

      case 'remove_key': {
        const c = findCredential(view, input);

        return proposal(
          {type: 'settings.removeCredential', credentialId: c.id},
          c.name,
        );
      }

      case 'set_theme': {
        const themes = [BUILT_IN_THEME, ...host.themes()];
        const t = pick(themes, input.theme!, t => [t.name, t.id], 'theme');
        if (t.id === view.theme)
          throw new Error(`The theme is already ${t.name}.`);

        return proposal({type: 'settings.setTheme', theme: t.id}, t.name);
      }
    }
  }

  async function apply(
    input: Input,
    {proposal: p, edited}: Approved<'settings'>,
  ): Promise<ToolResult> {
    const req = p.request;
    if (carriesApiKey(req)) return fail('An API key never goes in a proposal.');
    const note = edited
      ? ' The user changed your proposal before approving it.'
      : '';

    const before = host.view();

    // The card saves the key itself, straight to the host; the tool only checks that it did.
    if (req.type === 'settings.addCredential') {
      const known = credentialsBefore.get(input) ?? [];
      const saved = before.credentials.find(
        c =>
          c.providerId === req.credential.providerId &&
          c.hasKey &&
          !known.includes(c.id),
      );

      if (!saved)
        return fail(
          `No API key was saved for ${p.subject ?? req.credential.providerId}.`,
        );
      const models = before.models
        .filter(m => m.credentialId === saved.id)
        .map(m => m.name);

      return ok(
        `The user saved an API key for ${saved.name} on this computer; you can't see it.${note} ${
          models.length > 0
            ? `${models.join(', ')} now connect${models.length === 1 ? 's' : ''} with it.`
            : 'No enabled model uses it yet: add one with add_model.'
        }`,
        `Saved a key for ${saved.name}`,
      );
    }

    if (req.type === 'settings.updateCredential') {
      const c = before.credentials.find(c => c.id === req.credentialId);
      if (!c?.hasKey) return fail('No API key was saved.');

      return ok(
        `The user saved a new API key for ${c.name} on this computer; you can't see it. Models that use it connect with it from the next message.`,
        `Saved a new key for ${c.name}`,
      );
    }

    // The agent mustn't grant itself permissions, even with the user's approval of a proposal.
    if (req.type === 'settings.addRule' || req.type === 'settings.removeRule')
      return fail('Permission rules are only changed by the user.');

    let request = req;

    if (req.type === 'settings.selectModel') {
      // The client may have changed the proposal; the session's own thread is the only one it may switch.
      const {threadId: _, ...select} = req;
      request = threadId ? {...select, threadId} : select;
    }

    // Likewise, the agent may only change its own thread's settings.
    if (
      req.type === 'settings.setThreadAccess' ||
      req.type === 'settings.setThreadContext' ||
      req.type === 'settings.setThreadSubagentModel' ||
      req.type === 'settings.setThreadSubagentEffort'
    ) {
      if (!threadId) return fail('There is no thread to change.');
      request = {...req, threadId};
    }

    await host.handle(request);
    const view = host.view();
    const model = (id: string) => view.models.find(m => m.id === id);
    const keyNote = (m: ModelSummary | undefined) =>
      m?.keySource === 'missing'
        ? ` It has no API key yet: offer to add one for ${m.providerName} with set_key.`
        : '';

    switch (request.type) {
      case 'settings.setPolicy': {
        const {label, detail} = APPROVAL_POLICIES[request.policy];

        return ok(
          `New threads now start with the approval policy ${label}: ${detail} Threads already started keep their own; the user changes a thread's in its composer.${note}`,
          `Approval policy: ${label}`,
        );
      }

      case 'settings.selectModel': {
        const m = model(request.modelId);
        const name = m?.name ?? request.modelId;

        const effort = (threadId && request.effort) || m?.effort;

        return ok(
          `${threadId ? 'This thread now runs' : 'New threads now start'} on ${name}${effort ? ` at ${effort} effort` : ''}, from the user's next message.${note}${keyNote(m)}`,
          `Switched to ${name}`,
        );
      }

      case 'settings.setThreadContext':
        return ok(
          `This thread's context window is now ${request.contextLimit === null ? "its model's setting" : `capped at ${request.contextLimit} tokens`}, from the user's next message.${note}`,
          'Context window changed',
        );

      case 'settings.setThreadSubagentModel': {
        const name = request.modelId
          ? (model(request.modelId)?.name ?? request.modelId)
          : null;

        return ok(
          `This thread's subagents now run on ${name ?? "the app's subagent model"}, from the user's next message.${note}`,
          name ? `Subagents: ${name}` : 'Subagents: app default',
        );
      }

      case 'settings.setThreadSubagentEffort':
        return ok(
          `This thread's subagents now run at ${request.effort ? `${request.effort} effort, where their model offers it` : "their model's effort"}, from the user's next message.${note}`,
          request.effort
            ? `Subagent effort: ${request.effort}`
            : 'Subagent effort: model default',
        );

      case 'settings.setThreadAccess':
        return ok(
          `This thread's ${request.policy ? `approval policy is now ${APPROVAL_POLICIES[request.policy].label}, from your next action: ${APPROVAL_POLICIES[request.policy].detail.replace(/\.$/, '')}` : request.network ? `internet access is now ${NETWORK_ACCESS[request.network].label} (${NETWORK_ACCESS[request.network].detail.replace(/\.$/, '')}), from the user's next message` : `reasoning effort is now ${request.effort}, from the user's next message`}. New threads still start with ${APPROVAL_POLICIES[host.view().policy].label}.${note}`,
          request.policy
            ? `Approval policy: ${APPROVAL_POLICIES[request.policy].label}`
            : request.network
              ? `Internet access: ${NETWORK_ACCESS[request.network].label}`
              : `Effort: ${request.effort}`,
        );

      case 'settings.updateModel': {
        const m = model(request.modelId);
        if (
          request.update.effort === undefined &&
          request.update.contextLimit !== undefined
        )
          return ok(
            `${m?.name} now uses ${m?.contextLimit ?? m?.contextWindow} tokens of context in new threads; threads already started keep their own.${note}`,
            `${m?.name}: context window`,
          );

        return ok(
          `New threads on ${m?.name} now start at ${m?.effort} effort; threads already started keep their own.${note}`,
          `${m?.name}: ${m?.effort}`,
        );
      }

      case 'settings.addModels': {
        const added = view.models.filter(
          m => !before.models.some(b => b.id === m.id),
        );

        const names = added.map(m => m.name).join(', ');

        return ok(
          `Enabled ${names || 'nothing new'}. Switch to it with set_model.${note}${added.map(keyNote).join('')}`,
          `Added ${names}`,
        );
      }

      case 'settings.removeModel': {
        const name =
          before.models.find(m => m.id === request.modelId)?.name ??
          request.modelId;

        const now = currentModel(view);

        return ok(
          `Removed ${name}.${now ? ` This thread runs on ${now.name} from the next message.` : ' No models are enabled now.'}${note}`,
          `Removed ${name}`,
        );
      }

      case 'settings.setTheme': {
        const name = p.subject ?? request.theme;

        return ok(
          `The app now uses the ${name} theme, in every window.${note}`,
          `Theme: ${name}`,
        );
      }

      case 'settings.setIconTheme': {
        const name = p.subject ?? request.iconTheme;

        return ok(
          `The app now uses the ${name} file icon theme, in every window.${note}`,
          `File icon theme: ${name}`,
        );
      }

      case 'settings.removeCredential': {
        const c = before.credentials.find(c => c.id === request.credentialId);

        return ok(
          `Removed the API key for ${c?.name ?? 'that credential'} and its saved models.${note}`,
          `Removed the key for ${c?.name}`,
        );
      }
    }
  }

  return appActionTool({
    domain: 'settings',
    description: DESCRIPTION,
    schema: Input,
    needs: NEEDS,
    needsUser: p =>
      p.request.type === 'settings.addCredential' ||
      p.request.type === 'settings.updateCredential',
    propose(input) {
      const p = proposeFor(input);

      if (p?.request.type === 'settings.addCredential') {
        credentialsBefore.set(
          input,
          host.view().credentials.map(c => c.id),
        );
      }

      return p;
    },
    revise(proposed, revised) {
      const before = proposed.request;
      const after = revised.request;
      if (after.type !== before.type)
        throw new Error(
          "A proposal can't change into a different kind of change.",
        );
      if (carriesApiKey(after))
        throw new Error('An API key never goes in a proposal.');
      // A new key's name, and the address of an endpoint that has no fixed one, are the only things the card edits.
      if (
        before.type !== 'settings.addCredential' ||
        after.type !== 'settings.addCredential'
      )
        return proposed;
      const {name, baseURL} = after.credential;

      return {
        ...proposed,
        request: {
          ...before,
          credential: {
            ...before.credential,
            name,
            ...(before.credential.baseURL && baseURL ? {baseURL} : {}),
          },
        },
      };
    },
    async run(input, approved) {
      if (approved) return apply(input, approved);
      const view = host.view();
      if (input.action === 'catalog')
        return ok(
          formatCatalog(host.catalog(), view, input.provider),
          'Checked models',
        );

      return ok(
        formatView(
          view,
          currentModel(view),
          threadId !== null ? host.policyFor(threadId) : null,
          host.themes(),
          threadId !== null
            ? (host.threadSettingsFor?.(threadId) ?? null)
            : null,
        ),
        'Checked settings',
      );
    },
  });
}

function isSubscriptionCredential(c: CredentialSummary): boolean {
  return (
    c.authKind === 'claude-subscription' ||
    c.authKind === 'chatgpt-subscription'
  );
}

function subscriptionDetails(c: CredentialSummary): string {
  const details = [c.accountEmail, c.accountPlan].filter(Boolean);

  return details.length > 0 ? ` (${details.join(', ')})` : '';
}

function keyLabel(m: ModelSummary, view: SettingsView): string {
  if (m.keySource === 'env') return 'key from an environment variable';
  if (m.keySource === 'missing') return 'no API key';

  const cred = view.credentials.find(c => c.id === m.credentialId);

  if (cred && isSubscriptionCredential(cred)) {
    return `subscription: ${cred.name}${subscriptionDetails(cred)}`;
  }

  return `key: ${cred?.name ?? 'saved'}`;
}

function formatView(
  view: SettingsView,
  current: ModelSummary | undefined,
  /** The thread's own policy, or null outside a thread. */
  threadPolicy: ApprovalPolicy | null,
  userThemes: {id: string; name: string}[],
  threadSettings: ThreadSettingsSnapshot | null = null,
): string {
  const inThread = threadPolicy !== null;
  const shown = threadPolicy ?? view.policy;
  const policy = APPROVAL_POLICIES[shown];
  const lines = [
    `${inThread ? "This thread's approval policy" : 'Approval policy'}: ${policy.label} (${shown}). ${policy.detail}`,
    ...(inThread
      ? [
          `New threads start with: ${APPROVAL_POLICIES[view.policy].label} (${view.policy}).`,
        ]
      : []),
    `Other policies: ${ApprovalPolicy.options
      .filter(p => p !== shown)
      .map(p => `${APPROVAL_POLICIES[p].label} (${p})`)
      .join(', ')}.`,
  ];

  if (threadSettings) {
    const net = NETWORK_ACCESS[threadSettings.network];
    lines.push(
      `This thread's internet access: ${net.label} (${threadSettings.network}). ${net.detail}`,
    );

    if (threadSettings.effort)
      lines.push(`This thread's reasoning effort: ${threadSettings.effort}`);
    lines.push(
      `This thread's context limit: ${threadSettings.contextLimit ? `${threadSettings.contextLimit.toLocaleString('en-US')} tokens` : "model's setting"}`,
    );

    const subModel = threadSettings.subagentModelId
      ? (view.models.find(m => m.id === threadSettings.subagentModelId)?.name ??
        threadSettings.subagentModelId)
      : 'app default';

    lines.push(
      `This thread's subagents: ${subModel}${threadSettings.subagentEffort ? ` (${threadSettings.subagentEffort} effort)` : ''}`,
    );
  }

  if (current)
    lines.push(
      `${inThread ? 'This thread runs on' : 'New threads start with'}: ${current.name}`,
    );
  const nameOf = (id: string | null) =>
    view.models.find(m => m.id === id)?.name;

  lines.push(
    `Small model (thread titles): ${nameOf(view.smallModelId) ?? "automatic, the thread provider's small model"}. Changed in Settings > Models.`,
    `Subagent model: ${nameOf(view.subagentModelId) ?? "automatic, the thread's own model"}. Changed in Settings > Models.`,
    `Memory model (condenses long threads): ${nameOf(view.observerModelId) ?? 'automatic, the small model'}. Changed in Settings > Models.`,
    `Decision model (powers Auto approvals): ${nameOf(view.decisionModelId) ?? 'automatic, the small model'}. Changed in Settings > Models.`,
  );

  lines.push('Enabled models:');

  for (const m of view.models) {
    const effort = m.reasoning
      ? ` · effort ${m.effort} (${m.reasoning.levels.join(', ')})`
      : '';

    const marks = [
      m.id === current?.id && 'current',
      m.id === view.defaultModelId && 'default',
    ].filter(Boolean);

    lines.push(
      `- ${m.name}${marks.length > 0 ? ` [${marks.join(', ')}]` : ''} · ${m.providerName} · id ${m.id}${effort} · ${keyLabel(m, view)}`,
    );
  }

  if (view.models.length === 0) lines.push('- none yet');
  lines.push(
    'Saved credentials (API keys and subscriptions; encrypted on this computer; you never see secrets; subscriptions are connected or reconnected in Settings → Models):',
  );

  for (const c of view.credentials) {
    if (isSubscriptionCredential(c)) {
      const status = c.hasKey
        ? 'subscription connected'
        : 'subscription disconnected';

      lines.push(
        `- ${c.name} (${c.providerName})${subscriptionDetails(c)} · ${status} · used by ${plural(c.modelCount, 'model')}`,
      );
    } else {
      const where = c.baseURL ? ` · ${c.baseURL}` : '';
      lines.push(
        `- ${c.name} (${c.providerName})${where} · ${c.hasKey ? 'key saved' : 'no key'} · used by ${plural(c.modelCount, 'model')}`,
      );
    }
  }

  if (view.credentials.length === 0) lines.push('- none yet');
  const themes = [BUILT_IN_THEME, ...userThemes];
  const theme = themes.find(t => t.id === view.theme) ?? BUILT_IN_THEME;
  lines.push(
    `Theme: ${theme.name}. Available: ${themes.map(t => (t.id === t.name ? t.name : `${t.name} (${t.id})`)).join(', ')}.`,
  );

  return lines.join('\n');
}

function formatCatalog(
  catalog: Catalog,
  view: SettingsView,
  query: string | undefined,
): string {
  if (!query) {
    const ids = [
      ...new Set([
        ...Object.keys(DEFAULT_MODELS),
        ...view.credentials.map(c => c.providerId),
      ]),
    ];

    const known = ids.flatMap(id =>
      catalog[id] ? [`${catalog[id].name} (${id})`] : [],
    );

    return `Providers with keys or set up by default: ${known.join(', ')}. ${Object.keys(catalog).length} providers in all; pass provider to see one's models.`;
  }

  const provider = pick(
    listProviders(catalog),
    query,
    p => [p.name, p.id],
    'provider',
  );

  const models = [...catalog[provider.id]!.models].sort((a, b) =>
    b.releaseDate.localeCompare(a.releaseDate),
  );

  const lines = models.slice(0, 60).map(m => {
    const enabled = view.models.some(e => e.id === `${provider.id}/${m.id}`)
      ? ' · enabled'
      : '';

    const reasoning = m.reasoning
      ? ` · effort ${m.reasoning.levels.join(', ')}`
      : '';

    return `- ${m.name} (${m.id}) · ${Math.round(m.contextWindow / 1000)}K context${reasoning}${enabled}`;
  });

  if (models.length > 60) lines.push(`…and ${models.length - 60} older ones.`);
  const hasKey = view.credentials.some(
    c => c.providerId === provider.id && c.hasKey,
  );

  return [
    `${provider.name} (${provider.id}), newest first${hasKey ? '' : '; no API key saved for it yet'}:`,
    ...lines,
  ].join('\n');
}
