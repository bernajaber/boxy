import {execFile} from 'node:child_process';
import {promisify} from 'node:util';

import type {McpService} from '@n8n-werk/mcp';
import type {
  TodoConnectionState,
  TodoPlainMeta,
  TodoSourceConfig,
  TodoSourceId,
  TodoSourceMeta,
  TodoStatusOption,
  TodoStatusType,
} from '@n8n-werk/protocol/host-api/todos';

import {asRecord, asString, parseJsonLoose} from '../mcp-results';

export {asRecord, asString, parseJsonLoose};
import {LINEAR_DEFAULT_STATUSES, PLAIN_DEFAULT_STATUSES} from './capabilities';
import {notionAdapter} from './notion';

const execFileAsync = promisify(execFile);

export interface RemoteTodoRecord {
  externalId: string;
  key?: string;
  url?: string;
  title: string;
  notes?: string;
  remoteStatus?: TodoStatusOption;
  completed: boolean;
  remoteDue?: string | null;
  assignee?: string | null;
  priority?: string | null;
  team?: string | null;
  labels?: string[];
  statusOptions?: TodoStatusOption[];
  sourceMeta?: TodoSourceMeta;
  /** The property status is read from and written to, where the source names one (Notion). */
  statusProperty?: {name: string; checkbox: boolean};
  updatedAt: number;
}

export interface ParsedTaskRef {
  id: string;
  key?: string;
}

export interface AdapterSyncResult {
  items: RemoteTodoRecord[];
  connectionState: TodoConnectionState;
  error?: string;
}

export interface TodoAdapter {
  id: TodoSourceId;
  connectionState(
    mcp: McpService,
    config: TodoSourceConfig,
  ): TodoConnectionState;
  sync(mcp: McpService, config: TodoSourceConfig): Promise<AdapterSyncResult>;
  create?(
    mcp: McpService,
    config: TodoSourceConfig,
    input: {title: string; notes?: string; plannedFor?: string | null},
  ): Promise<RemoteTodoRecord>;
  update?(
    mcp: McpService,
    config: TodoSourceConfig,
    item: RemoteTodoRecord,
    patch: {
      title?: string;
      notes?: string;
      completed?: boolean;
      statusId?: string;
      plannedFor?: string | null;
    },
  ): Promise<Partial<RemoteTodoRecord> | void>;
  remove?(
    mcp: McpService,
    config: TodoSourceConfig,
    item: RemoteTodoRecord,
  ): Promise<void>;
  postComment?(
    mcp: McpService,
    config: TodoSourceConfig,
    item: RemoteTodoRecord,
    body: string,
  ): Promise<{ok: boolean; error?: string}>;
  /** Parse a user-entered ID or URL for this source. */
  parseRef?(text: string): ParsedTaskRef | null;
  /** Extract candidate refs/URLs from free text (branch, PR, message). */
  extractRefs?(text: string): ParsedTaskRef[];
  /** Fetch a single remote item by ID/key on demand (outside the synced inbox). */
  fetchById?(
    mcp: McpService,
    config: TodoSourceConfig,
    id: string,
  ): Promise<RemoteTodoRecord | null>;
}

export function mcpConnectionState(
  mcp: McpService,
  serverName: string,
): TodoConnectionState {
  const status = mcp.server(serverName);
  if (!status) return 'disconnected';

  switch (status.state) {
    case 'connected':
      return 'connected';
    case 'needs-auth':
    case 'authorizing':
      return 'needs-auth';
    case 'error':
      return 'error';
    case 'starting':
    case 'idle':
      return status.signedIn ? 'connected' : 'disconnected';
    default:
      return 'disconnected';
  }
}

export function extractArray(parsed: unknown, keys: string[]): unknown[] {
  if (Array.isArray(parsed)) return parsed;
  const obj = asRecord(parsed);
  if (!obj) return [];

  for (const key of keys) {
    const val = obj[key];
    if (Array.isArray(val)) return val;
    const nested = asRecord(val);
    if (nested && Array.isArray(nested.nodes)) return nested.nodes;
  }

  return [];
}

export function pickTool(
  mcp: McpService,
  serverName: string,
  candidates: readonly string[],
): string | null {
  const tools = mcp.server(serverName)?.tools ?? [];
  const names = new Set(tools.map(t => t.name));

  for (const candidate of candidates) {
    if (names.has(candidate)) return candidate;
  }

  // Fallback: normalized match ignoring hyphens/underscores
  const norm = (s: string) => s.toLowerCase().replace(/[-_]/g, '');
  const byNorm = new Map(tools.map(t => [norm(t.name), t.name]));

  for (const candidate of candidates) {
    const match = byNorm.get(norm(candidate));
    if (match) return match;
  }

  return null;
}

export function extractLabels(raw: unknown): string[] | undefined {
  const arr = Array.isArray(raw)
    ? raw
    : Array.isArray(asRecord(raw)?.nodes)
      ? (asRecord(raw)!.nodes as unknown[])
      : [];

  const out = arr
    .map(
      item =>
        asString(item) ??
        asString(asRecord(item)?.name) ??
        asString(asRecord(asRecord(item)?.labelType)?.name),
    )
    .filter((v): v is string => Boolean(v));

  return out.length > 0 ? out : undefined;
}

function mapLinearPriority(raw: unknown): string | undefined {
  if (typeof raw === 'string') return asString(raw);

  switch (raw) {
    case 1:
      return 'Urgent';
    case 2:
      return 'High';
    case 3:
      return 'Medium';
    case 4:
      return 'Low';
    default:
      return undefined;
  }
}

function mapLinearStatusType(raw?: string): TodoStatusType {
  const lower = (raw ?? '').toLowerCase();
  if (lower.includes('backlog') || lower.includes('triage')) return 'backlog';
  if (lower.includes('cancel') || lower.includes('duplicate'))
    return 'canceled';
  if (lower.includes('done') || lower.includes('complete')) return 'completed';
  if (
    lower.includes('progress') ||
    lower.includes('review') ||
    lower === 'started'
  )
    return 'started';

  return 'unstarted';
}

function resolveDueDate(
  plannedFor: string | null | undefined,
): string | undefined {
  if (!plannedFor) return undefined;
  const now = new Date();
  if (plannedFor === 'today') return now.toISOString().slice(0, 10);

  if (plannedFor === 'tomorrow') {
    const d = new Date(now.getTime() + 86_400_000);

    return d.toISOString().slice(0, 10);
  }

  return plannedFor;
}

const localAdapter: TodoAdapter = {
  id: 'local',
  connectionState: () => 'built-in',
  sync: async () => ({items: [], connectionState: 'built-in'}),
};

const linearAdapter: TodoAdapter = {
  id: 'linear',
  connectionState: mcp => mcpConnectionState(mcp, 'linear'),
  async sync(mcp, config) {
    const server = config.mcpServer ?? 'linear';
    const args: Record<string, unknown> = {
      limit: 50,
      includeArchived: false,
    };

    if (!config.scope || config.scope === 'assigned-to-me') {
      args.assignee = 'me';
    }

    const res = await mcp.callToolRaw(server, 'list_issues', args);

    if (!res.ok) {
      return {
        items: [],
        connectionState: res.needsAuth ? 'needs-auth' : 'error',
        error: res.error,
      };
    }

    const parsed = parseJsonLoose(res.text, res.structuredContent);
    const rows = extractArray(parsed, ['issues', 'nodes', 'items', 'data']);
    const now = Date.now();
    const items: RemoteTodoRecord[] = [];

    for (const row of rows) {
      const r = asRecord(row);
      if (!r) continue;
      const externalId = asString(r.id) ?? asString(r.identifier);
      const title = asString(r.title);
      if (!externalId || !title) continue;

      const stateObj = asRecord(r.state) ?? asRecord(r.status);
      const stateLabel =
        asString(stateObj?.name) ??
        asString(r.status) ??
        asString(r.state) ??
        'Todo';

      const stateId =
        asString(stateObj?.id) ?? stateLabel.toLowerCase().replace(/\s+/g, '-');

      const stateType = mapLinearStatusType(
        asString(stateObj?.type) ?? stateLabel,
      );

      const completed = stateType === 'completed' || stateType === 'canceled';
      const updatedStr = asString(r.updatedAt);
      const assigneeObj = asRecord(r.assignee);
      const assignee =
        asString(assigneeObj?.name) ??
        asString(assigneeObj?.displayName) ??
        asString(r.assignee) ??
        null;

      const priority =
        asString(r.priorityLabel) ?? mapLinearPriority(r.priority) ?? null;

      const teamObj = asRecord(r.team);
      const team = asString(teamObj?.name) ?? asString(r.team) ?? null;
      const labels = extractLabels(r.labels);

      items.push({
        externalId,
        key: asString(r.identifier),
        url: asString(r.url),
        title,
        notes: asString(r.description),
        remoteStatus: {id: stateId, label: stateLabel, type: stateType},
        completed,
        remoteDue: asString(r.dueDate) ?? null,
        assignee,
        priority,
        team,
        ...(labels ? {labels} : {}),
        statusOptions: LINEAR_DEFAULT_STATUSES,
        updatedAt: updatedStr ? Date.parse(updatedStr) || now : now,
      });
    }

    return {items, connectionState: 'connected'};
  },
  async update(mcp, config, item, patch) {
    const server = config.mcpServer ?? 'linear';
    const args: Record<string, unknown> = {id: item.externalId};

    if (patch.statusId) {
      const opt =
        item.statusOptions?.find(s => s.id === patch.statusId) ??
        LINEAR_DEFAULT_STATUSES.find(s => s.id === patch.statusId);

      args.state = opt?.label ?? patch.statusId;
    } else if (patch.completed !== undefined) {
      args.state = patch.completed ? 'Done' : 'Todo';
    } else {
      return;
    }

    const res = await mcp.callToolRaw(server, 'save_issue', args);
    if (!res.ok) throw new Error(res.error ?? 'Failed to update Linear issue.');

    if (patch.statusId) {
      const opt =
        item.statusOptions?.find(s => s.id === patch.statusId) ??
        LINEAR_DEFAULT_STATUSES.find(s => s.id === patch.statusId);

      if (opt) {
        return {
          remoteStatus: opt,
          completed: opt.type === 'completed' || opt.type === 'canceled',
        };
      }
    } else if (patch.completed !== undefined) {
      const opt = patch.completed
        ? LINEAR_DEFAULT_STATUSES.find(s => s.id === 'done')!
        : LINEAR_DEFAULT_STATUSES.find(s => s.id === 'todo')!;

      return {remoteStatus: opt, completed: patch.completed};
    }
  },
  async postComment(mcp, config, item, body) {
    const server = config.mcpServer ?? 'linear';
    const res = await mcp.callToolRaw(server, 'save_comment', {
      issueId: item.externalId,
      body,
    });

    return res.ok
      ? {ok: true}
      : {ok: false, error: res.error ?? 'Failed to post Linear comment.'};
  },
};

const todoistAdapter: TodoAdapter = {
  id: 'todoist',
  connectionState: mcp => mcpConnectionState(mcp, 'todoist'),
  async sync(mcp, config) {
    const server = config.mcpServer ?? 'todoist';
    const listTool =
      pickTool(mcp, server, [
        'find-tasks',
        'find_tasks',
        'get_tasks',
        'list_tasks',
        'find-tasks-by-date',
      ]) ?? 'find-tasks';

    const res = await mcp.callToolRaw(server, listTool, {});

    if (!res.ok) {
      return {
        items: [],
        connectionState: res.needsAuth ? 'needs-auth' : 'error',
        error: res.error,
      };
    }

    const parsed = parseJsonLoose(res.text, res.structuredContent);
    const rows = extractArray(parsed, ['tasks', 'results', 'items', 'data']);
    const now = Date.now();
    const items: RemoteTodoRecord[] = [];

    for (const row of rows) {
      const r = asRecord(row);
      if (!r) continue;
      const externalId = asString(r.id);
      const title = asString(r.content) ?? asString(r.title);
      if (!externalId || !title) continue;
      const dueObj = asRecord(r.due);
      const dueDate =
        asString(dueObj?.date) ??
        asString(r.dueDate) ??
        asString(r.due) ??
        null;

      items.push({
        externalId,
        url: asString(r.url),
        title,
        notes: asString(r.description),
        completed: Boolean(r.checked ?? r.isCompleted ?? r.is_completed),
        remoteDue: dueDate,
        updatedAt: now,
      });
    }

    return {items, connectionState: 'connected'};
  },
  async create(mcp, config, input) {
    const server = config.mcpServer ?? 'todoist';
    const tool =
      pickTool(mcp, server, [
        'add-tasks',
        'add_tasks',
        'create_task',
        'add_task',
      ]) ?? 'add-tasks';

    const due = resolveDueDate(input.plannedFor);
    const taskPayload: Record<string, unknown> = {
      content: input.title,
      ...(input.notes ? {description: input.notes} : {}),
      ...(due ? {dueString: due} : {}),
    };

    const args = tool.includes('tasks') ? {tasks: [taskPayload]} : taskPayload;
    const res = await mcp.callToolRaw(server, tool, args);
    if (!res.ok) throw new Error(res.error ?? 'Failed to create Todoist task.');

    const parsed = parseJsonLoose(res.text, res.structuredContent);
    const rows = extractArray(parsed, ['tasks', 'results', 'items']);
    const first = asRecord(rows[0] ?? parsed);

    return {
      externalId: asString(first?.id) ?? `tmp-${Date.now()}`,
      url: asString(first?.url),
      title: input.title,
      notes: input.notes,
      completed: false,
      remoteDue: due ?? null,
      updatedAt: Date.now(),
    };
  },
  async update(mcp, config, item, patch) {
    const server = config.mcpServer ?? 'todoist';

    if (patch.completed === true) {
      const completeTool = pickTool(mcp, server, [
        'complete-tasks',
        'complete_tasks',
        'complete_task',
        'close_task',
      ]);

      if (completeTool) {
        const args = completeTool.includes('tasks')
          ? {ids: [item.externalId]}
          : {id: item.externalId};

        const res = await mcp.callToolRaw(server, completeTool, args);
        if (!res.ok)
          throw new Error(res.error ?? 'Failed to complete Todoist task.');
      }
    }

    if (
      patch.title !== undefined ||
      patch.notes !== undefined ||
      patch.plannedFor !== undefined
    ) {
      const updateTool = pickTool(mcp, server, [
        'update-tasks',
        'update_tasks',
        'update_task',
      ]);

      if (updateTool) {
        const due = resolveDueDate(patch.plannedFor);
        const taskPatch: Record<string, unknown> = {
          id: item.externalId,
          ...(patch.title !== undefined ? {content: patch.title} : {}),
          ...(patch.notes !== undefined ? {description: patch.notes} : {}),
          ...(patch.plannedFor !== undefined
            ? {dueString: due ?? 'no date'}
            : {}),
        };

        const args = updateTool.includes('tasks')
          ? {tasks: [taskPatch]}
          : taskPatch;

        const res = await mcp.callToolRaw(server, updateTool, args);
        if (!res.ok)
          throw new Error(res.error ?? 'Failed to update Todoist task.');
      }
    }
  },
  async remove(mcp, config, item) {
    const server = config.mcpServer ?? 'todoist';
    const delTool = pickTool(mcp, server, [
      'delete-object',
      'delete_task',
      'delete-tasks',
    ]);

    if (!delTool) return;
    const args =
      delTool === 'delete-object'
        ? {type: 'task', id: item.externalId}
        : {id: item.externalId};

    const res = await mcp.callToolRaw(server, delTool, args);
    if (!res.ok) throw new Error(res.error ?? 'Failed to delete Todoist task.');
  },
  async postComment(mcp, config, item, body) {
    const server = config.mcpServer ?? 'todoist';
    const tool = pickTool(mcp, server, [
      'add-comments',
      'add_comment',
      'create_comment',
    ]);

    if (!tool) return {ok: false, error: 'Todoist MCP comment tool not found.'};
    const args = tool.includes('comments')
      ? {comments: [{taskId: item.externalId, content: body}]}
      : {taskId: item.externalId, content: body};

    const res = await mcp.callToolRaw(server, tool, args);

    return res.ok
      ? {ok: true}
      : {ok: false, error: res.error ?? 'Failed to post Todoist comment.'};
  },
};

interface GithubSearch {
  kind: 'issue' | 'pr';
  query: string;
}

/**
 * The searches behind each GitHub scope. GitHub's MCP server scopes `search_issues` to issues and
 * `search_pull_requests` to pull requests, so issues and PRs need separate searches.
 * `review-requested:@me` also matches PRs that request a review from one of the user's teams.
 */
function githubSearches(scope: string | undefined): GithubSearch[] {
  const assigned: GithubSearch[] = [
    {kind: 'pr', query: 'is:open is:pr assignee:@me'},
    {kind: 'issue', query: 'is:open is:issue assignee:@me'},
  ];

  if (scope === 'assigned-to-me') return assigned;

  return [
    {kind: 'pr', query: 'is:open is:pr review-requested:@me'},
    ...assigned,
  ];
}

/** `owner/repo` from a search result's `repository_url` or `html_url`. */
function githubRepo(r: Record<string, unknown>): string | undefined {
  const api = asString(r.repository_url)?.match(/\/repos\/([^/]+\/[^/]+)$/);
  if (api?.[1]) return api[1];
  const web = asString(r.html_url)?.match(
    /github\.com\/([^/]+\/[^/]+)\/(?:issues|pull)\//,
  );

  return web?.[1];
}

function githubRecord(row: unknown, now: number): RemoteTodoRecord | undefined {
  const r = asRecord(row);
  if (!r) return undefined;
  const title = asString(r.title);
  const num = typeof r.number === 'number' ? r.number : undefined;
  const key = num === undefined ? undefined : `${githubRepo(r) ?? ''}#${num}`;

  // Search results carry a numeric id that's unique across repos; a bare number isn't.
  const externalId =
    typeof r.id === 'number' ? String(r.id) : (asString(r.id) ?? key);

  if (!externalId || !title) return undefined;

  const assigneeObj = asRecord(r.assignee);
  const assignee =
    asString(assigneeObj?.login) ?? asString(asRecord(r.user)?.login) ?? null;

  const labels = extractLabels(r.labels);
  const updatedStr = asString(r.updated_at) ?? asString(r.updatedAt);

  return {
    externalId,
    key,
    url: asString(r.html_url) ?? asString(r.url),
    title,
    notes: asString(r.body),
    completed: asString(r.state) === 'closed',
    assignee,
    team: githubRepo(r) ?? null,
    ...(labels ? {labels} : {}),
    updatedAt: updatedStr ? Date.parse(updatedStr) || now : now,
  };
}

const githubAdapter: TodoAdapter = {
  id: 'github',
  connectionState: mcp => mcpConnectionState(mcp, 'github'),
  async sync(mcp, config) {
    const server = config.mcpServer ?? 'github';
    const issueTool =
      pickTool(mcp, server, ['search_issues']) ?? 'search_issues';

    // Older servers have no search_pull_requests; their search_issues takes `is:pr` as-is.
    const prTool = pickTool(mcp, server, ['search_pull_requests']) ?? issueTool;

    const results = await Promise.all(
      githubSearches(config.scope).map(({kind, query}) =>
        mcp.callToolRaw(server, kind === 'pr' ? prTool : issueTool, {
          q: query,
          query,
          perPage: 30,
        }),
      ),
    );

    // Keep the last good list rather than showing a partial one when any search fails.
    const failed = results.find(res => !res.ok);

    if (failed) {
      return {
        items: [],
        connectionState: failed.needsAuth ? 'needs-auth' : 'error',
        error: failed.error,
      };
    }

    const now = Date.now();
    const items: RemoteTodoRecord[] = [];
    const seen = new Set<string>();

    for (const res of results) {
      const parsed = parseJsonLoose(res.text, res.structuredContent);
      const rows = extractArray(parsed, ['items', 'issues', 'pull_requests']);

      for (const row of rows) {
        const rec = githubRecord(row, now);
        // A PR can be both assigned to the user and waiting on their review.
        if (!rec || seen.has(rec.externalId)) continue;
        seen.add(rec.externalId);
        items.push(rec);
      }
    }

    return {items, connectionState: 'connected'};
  },
};

const gmailAdapter: TodoAdapter = {
  id: 'gmail',
  connectionState: mcp => mcpConnectionState(mcp, 'gmail'),
  async sync(mcp, config) {
    const server = config.mcpServer ?? 'gmail';
    const query = config.scope || 'is:starred';
    const res = await mcp.callToolRaw(server, 'search_threads', {
      query,
      maxResults: 25,
    });

    if (!res.ok) {
      return {
        items: [],
        connectionState: res.needsAuth ? 'needs-auth' : 'error',
        error: res.error,
      };
    }

    const parsed = parseJsonLoose(res.text, res.structuredContent);
    const rows = extractArray(parsed, ['threads', 'items', 'messages']);
    const now = Date.now();
    const items: RemoteTodoRecord[] = [];

    for (const row of rows) {
      const r = asRecord(row);
      if (!r) continue;
      const externalId = asString(r.id) ?? asString(r.threadId);
      const title =
        asString(r.subject) ??
        asString(r.snippet)?.slice(0, 90) ??
        (externalId ? `Email thread ${externalId.slice(0, 8)}` : undefined);

      if (!externalId || !title) continue;

      items.push({
        externalId,
        url: `https://mail.google.com/mail/u/0/#inbox/${externalId}`,
        title,
        notes: asString(r.snippet),
        completed: false,
        updatedAt: now,
      });
    }

    return {items, connectionState: 'connected'};
  },
  async postComment(mcp, config, item, body) {
    const server = config.mcpServer ?? 'gmail';
    const res = await mcp.callToolRaw(server, 'create_draft', {
      threadId: item.externalId,
      body,
    });

    return res.ok
      ? {ok: true}
      : {ok: false, error: res.error ?? 'Failed to create Gmail draft.'};
  },
};

const remindersAdapter: TodoAdapter = {
  id: 'reminders',
  connectionState: (_mcp, config) => {
    if (process.platform !== 'darwin') return 'unavailable';

    return config.enabled ? 'connected' : 'disconnected';
  },
  async sync(_mcp, config) {
    if (process.platform !== 'darwin') {
      return {items: [], connectionState: 'unavailable'};
    }

    if (!config.enabled) {
      return {items: [], connectionState: 'disconnected'};
    }

    const script = `
      const app = Application('Reminders');
      const out = [];
      const listName = ${JSON.stringify(config.defaultList ?? '')};
      const lists = listName ? app.lists.whose({name: listName})() : app.lists();
      for (const list of lists) {
        const rems = list.reminders.whose({completed: false})();
        for (const r of rems.slice(0, 50)) {
          const due = r.dueDate();
          out.push({
            id: String(r.id()),
            title: String(r.name() || ''),
            notes: r.body() ? String(r.body()) : '',
            due: due ? due.toISOString().slice(0, 10) : null,
          });
        }
      }
      JSON.stringify(out);
    `;

    try {
      const {stdout} = await execFileAsync(
        'osascript',
        ['-l', 'JavaScript', '-e', script],
        {
          timeout: 10_000,
        },
      );

      const parsed = parseJsonLoose(stdout);
      const rows = Array.isArray(parsed) ? parsed : [];
      const now = Date.now();
      const items: RemoteTodoRecord[] = [];

      for (const row of rows) {
        const r = asRecord(row);
        if (!r) continue;
        const externalId = asString(r.id);
        const title = asString(r.title);
        if (!externalId || !title) continue;

        items.push({
          externalId,
          title,
          notes: asString(r.notes),
          completed: false,
          remoteDue: asString(r.due) ?? null,
          updatedAt: now,
        });
      }

      return {items, connectionState: 'connected'};
    } catch (err) {
      return {
        items: [],
        connectionState: 'error',
        error:
          err instanceof Error
            ? err.message
            : 'Could not read Apple Reminders.',
      };
    }
  },
};

const PLAIN_URL_RE =
  /(?:https?:\/\/)?app\.plain\.com\/(?:workspace\/[^/\s]+\/)?thread\/([a-zA-Z0-9_-]+)(?:[/?#]\S*)?/i;

const PLAIN_URL_GLOBAL =
  /https?:\/\/app\.plain\.com\/(?:workspace\/[^/\s]+\/)?thread\/([a-zA-Z0-9_-]+)/gi;

const PLAIN_THREAD_ID_RE = /^th_[a-zA-Z0-9]{6,}$/;
const PLAIN_SHORT_REF_RE = /^T-(\d+)$/i;
const PLAIN_SHORT_REF_GLOBAL = /(?<![A-Za-z0-9])(T-\d+)(?![A-Za-z0-9])/g;
const PLAIN_THREAD_ID_GLOBAL =
  /(?<![A-Za-z0-9])(th_[a-zA-Z0-9]{8,})(?![A-Za-z0-9])/g;

export function parsePlainRef(raw: string): ParsedTaskRef | null {
  const text = raw.trim();
  if (!text) return null;
  const urlMatch = PLAIN_URL_RE.exec(text);

  if (urlMatch?.[1]) {
    return {id: urlMatch[1], key: formatPlainKey(urlMatch[1])};
  }

  if (PLAIN_THREAD_ID_RE.test(text)) {
    return {id: text, key: formatPlainKey(text)};
  }

  const shortMatch = PLAIN_SHORT_REF_RE.exec(text);

  if (shortMatch) {
    const key = `T-${shortMatch[1]}`;

    return {id: key, key};
  }

  return null;
}

export function extractPlainRefs(text: string): ParsedTaskRef[] {
  if (!text) return [];
  const seen = new Set<string>();
  const out: ParsedTaskRef[] = [];

  const push = (id: string, key?: string) => {
    if (seen.has(id)) return;
    seen.add(id);
    out.push({id, key: key ?? formatPlainKey(id)});
  };

  for (const m of text.matchAll(PLAIN_URL_GLOBAL)) {
    if (m[1]) push(m[1]);
  }

  for (const m of text.matchAll(PLAIN_THREAD_ID_GLOBAL)) {
    if (m[1]) push(m[1]);
  }

  if (/\bplain\b/i.test(text)) {
    for (const m of text.matchAll(PLAIN_SHORT_REF_GLOBAL)) {
      if (m[1]) push(m[1].toUpperCase(), m[1].toUpperCase());
    }
  }

  return out;
}

function formatPlainKey(id: string, ref?: string): string {
  if (ref && ref.trim()) {
    return /^\d+$/.test(ref.trim()) ? `T-${ref.trim()}` : ref.trim();
  }

  if (/^T-\d+$/i.test(id)) return id.toUpperCase();

  if (id.startsWith('th_') && id.length > 14) {
    return `th_…${id.slice(-4)}`;
  }

  return id;
}

function plainStatusOption(raw: unknown): TodoStatusOption {
  const str = (
    asString(raw) ??
    asString(asRecord(raw)?.name) ??
    'TODO'
  ).toUpperCase();

  if (
    str.includes('DONE') ||
    str.includes('CLOSED') ||
    str.includes('RESOLVED')
  ) {
    return PLAIN_DEFAULT_STATUSES[2]!;
  }

  if (str.includes('SNOOZ')) {
    return PLAIN_DEFAULT_STATUSES[1]!;
  }

  return PLAIN_DEFAULT_STATUSES[0]!;
}

function plainPriorityLabel(raw: unknown): string | undefined {
  if (typeof raw === 'number') {
    return ['Urgent', 'High', 'Normal', 'Low'][raw] ?? undefined;
  }

  const str = asString(raw);
  if (!str) return undefined;
  if (/^0$|^urgent$/i.test(str)) return 'Urgent';
  if (/^1$|^high$/i.test(str)) return 'High';
  if (/^2$|^normal$|^medium$/i.test(str)) return 'Normal';
  if (/^3$|^low$/i.test(str)) return 'Low';

  return str;
}

export function parsePlainThreadRecord(
  raw: unknown,
  fallbackId?: string,
): RemoteTodoRecord | null {
  const outer = asRecord(raw);
  if (outer && 'thread' in outer && outer.thread === null) return null;
  const data = asRecord(outer?.data);
  if (data && 'thread' in data && data.thread === null) return null;
  const r = asRecord(data?.thread) ?? asRecord(outer?.thread) ?? outer;
  if (!r) return null;
  const rawId = asString(r.id) ?? asString(r.threadId);
  const rawTitle = asString(r.title) ?? asString(r.previewText)?.slice(0, 120);
  // Require real thread fields so error/empty payloads never turn into synthetic threads.
  if (!rawId && !rawTitle) return null;
  const externalId = rawId ?? fallbackId;
  const title =
    rawTitle ??
    (externalId ? `Plain thread ${formatPlainKey(externalId)}` : undefined);

  if (!externalId || !title) return null;

  const status = plainStatusOption(r.status);
  const customer = asRecord(r.customer);
  const customerName =
    asString(customer?.fullName) ??
    asString(customer?.shortName) ??
    asString(customer?.name) ??
    asString(r.customerName);

  const customerEmail =
    asString(asRecord(customer?.email)?.email) ??
    asString(customer?.email) ??
    asString(r.customerEmail);

  const company =
    asRecord(r.company) ?? asRecord(r.tenant) ?? asRecord(customer?.company);

  const companyName = asString(company?.name) ?? asString(r.companyName);
  const tier =
    asString(asRecord(r.tier)?.name) ??
    asString(asRecord(customer?.tier)?.name) ??
    asString(r.tierName) ??
    asString(r.tier);

  const channel = asString(r.channel) ?? asString(asRecord(r.source)?.type);
  const sla =
    asString(r.sla) ?? asString(asRecord(r.nextResponseSla)?.remaining);

  const entries = extractArray(r, ['timelineEntries', 'messages', 'entries']);
  const lastEntry =
    entries.length > 0 ? asRecord(entries[entries.length - 1]) : null;

  const latestMessage =
    asString(r.latestMessage) ??
    asString(lastEntry?.text) ??
    asString(lastEntry?.body) ??
    asString(r.previewText);

  const latestMessageAuthor =
    asString(asRecord(lastEntry?.actor)?.name) ??
    asString(lastEntry?.author) ??
    customerName;

  const latestMessageAt =
    asString(lastEntry?.timestamp) ?? asString(lastEntry?.createdAt);

  const plainMeta: TodoPlainMeta = {
    ...(customerName ? {customerName} : {}),
    ...(customerEmail ? {customerEmail} : {}),
    ...(companyName ? {companyName} : {}),
    ...(tier ? {tier} : {}),
    ...(sla ? {sla} : {}),
    ...(channel ? {channel} : {}),
    ...(latestMessage ? {latestMessage} : {}),
    ...(latestMessageAuthor ? {latestMessageAuthor} : {}),
    ...(latestMessageAt ? {latestMessageAt} : {}),
  };

  const ref =
    asString(r.ref) ??
    asString(r.externalId) ??
    (typeof r.ref === 'number' ? String(r.ref) : undefined);

  const key = formatPlainKey(externalId, ref);
  const url =
    asString(r.url) ??
    `https://app.plain.com/thread/${encodeURIComponent(externalId)}`;

  const assignee =
    asString(asRecord(r.assignedToUser)?.fullName) ??
    asString(asRecord(r.assignee)?.name) ??
    asString(r.assignee) ??
    null;

  const labels = extractLabels(r.labels ?? r.labelTypes);

  return {
    externalId,
    key,
    url,
    title,
    notes: asString(r.description) ?? asString(r.previewText),
    remoteStatus: status,
    completed: status.type === 'completed',
    assignee,
    priority: plainPriorityLabel(r.priority) ?? null,
    labels,
    statusOptions: PLAIN_DEFAULT_STATUSES,
    sourceMeta:
      Object.keys(plainMeta).length > 0 ? {plain: plainMeta} : undefined,
    updatedAt: parseTimestamp(r.updatedAt ?? r.createdAt) ?? Date.now(),
  };
}

function parseTimestamp(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  const s = asString(raw);
  if (!s) return undefined;
  const ms = Date.parse(s);

  return Number.isFinite(ms) ? ms : undefined;
}

function extractPlainRows(parsed: unknown): unknown[] {
  const direct = extractArray(parsed, [
    'threads',
    'items',
    'edges',
    'results',
    'nodes',
  ]);

  if (direct.length > 0) return direct;
  const rec = asRecord(parsed);
  const nested =
    asRecord(rec?.threads) ??
    asRecord(asRecord(rec?.data)?.threads) ??
    asRecord(rec?.data);

  if (nested) {
    return extractArray(nested, ['edges', 'nodes', 'items', 'threads']);
  }

  return [];
}

function normalizeToolKey(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function findPlainTool(
  mcp: McpService,
  server: string,
  candidates: readonly string[],
): string | null {
  const tools = mcp.server(server)?.tools ?? [];
  if (tools.length === 0) return null;
  const names = new Set(tools.map(t => t.name));

  for (const c of candidates) {
    if (names.has(c)) return c;
  }

  const normMap = new Map(tools.map(t => [normalizeToolKey(t.name), t.name]));

  for (const c of candidates) {
    const hit = normMap.get(normalizeToolKey(c));
    if (hit) return hit;
  }

  return null;
}

function pickPlainTool(
  mcp: McpService,
  server: string,
  candidates: readonly string[],
): string {
  return findPlainTool(mcp, server, candidates) ?? candidates[0]!;
}

const PLAIN_NOT_FOUND_RE =
  /thread not found|could not find|does not exist|404/i;

const plainAdapter: TodoAdapter = {
  id: 'plain',
  connectionState: (mcp, config) =>
    mcpConnectionState(mcp, config.mcpServer ?? 'plain'),
  parseRef: parsePlainRef,
  extractRefs: extractPlainRefs,
  async sync(mcp, config) {
    const server = config.mcpServer ?? 'plain';
    const tool = pickPlainTool(mcp, server, [
      'list_threads',
      'listThreads',
      'get_threads',
      'getThreads',
      'search_threads',
      'searchThreads',
      'threads',
    ]);

    const args: Record<string, unknown> = {first: 30, limit: 30};
    let currentUserId: string | undefined;
    let currentUserName: string | undefined;
    let fallbackWarning: string | undefined;
    const scope = config.scope ?? 'all';
    let filterToCurrentUser = false;

    if (scope === 'assigned-to-me') {
      const meTool = findPlainTool(mcp, server, [
        'get_current_user',
        'getCurrentUser',
        'current_user',
        'get_my_user',
        'getMyUser',
        'my_user',
        'myUser',
        'me',
        'whoami',
      ]);

      if (meTool) {
        const meRes = await mcp.callToolRaw(server, meTool, {});

        if (meRes.ok) {
          const meParsed = parseJsonLoose(meRes.text, meRes.structuredContent);
          const meData = asRecord(asRecord(meParsed)?.data);
          const meObj =
            asRecord(asRecord(meParsed)?.user) ??
            asRecord(meData?.myUser) ??
            asRecord(meData?.user) ??
            asRecord(meData?.me) ??
            asRecord(asRecord(meParsed)?.myUser) ??
            asRecord(asRecord(meParsed)?.me) ??
            asRecord(meParsed);

          currentUserId = asString(meObj?.id);
          currentUserName =
            asString(meObj?.fullName) ??
            asString(meObj?.publicName) ??
            asString(meObj?.name) ??
            asString(meObj?.email);
        }
      }

      if (currentUserId || currentUserName) {
        filterToCurrentUser = true;

        if (currentUserId) {
          args.assignedToUser = [currentUserId];
          args.assignedToUserId = currentUserId;
          args.filters = {assignedToUser: [currentUserId]};
        } else {
          args.assignedToMe = true;
          args.assignee = 'me';
        }
      } else {
        fallbackWarning =
          'Could not identify your Plain user for "Assigned to me", so Plain is showing all threads. Switch scope to "All threads" to hide this notice.';
      }
    } else if (scope !== 'all') {
      args.query = scope;
    }

    let res = await mcp.callToolRaw(server, tool, args);

    // Retry once without paging/filter alias arguments if a strict MCP server rejects unknown parameter aliases.
    if (
      !res.ok &&
      !res.needsAuth &&
      /unrecognized|unknown|additional|invalid.*(?:param|arg)|schema/i.test(
        res.error ?? '',
      )
    ) {
      const retryArgs: Record<string, unknown> =
        scope !== 'all' && scope !== 'assigned-to-me' ? {query: scope} : {};

      res = await mcp.callToolRaw(server, tool, retryArgs);
    }

    if (!res.ok) {
      return {
        items: [],
        connectionState: res.needsAuth ? 'needs-auth' : 'error',
        error: res.error,
      };
    }

    const parsed = parseJsonLoose(res.text, res.structuredContent);
    const rows = extractPlainRows(parsed);
    const items: RemoteTodoRecord[] = [];

    for (const row of rows) {
      const node = asRecord(row)?.node ?? row;
      const rec = parsePlainThreadRecord(node);
      if (!rec) continue;

      if (filterToCurrentUser) {
        const nodeRec = asRecord(node);
        const assigneeField =
          nodeRec?.assignedTo ?? nodeRec?.assignedToUser ?? nodeRec?.assignee;

        const assignedId = asString(asRecord(assigneeField)?.id);

        if (currentUserId && assignedId) {
          if (assignedId !== currentUserId) continue;
        } else {
          const matchesName =
            currentUserName &&
            rec.assignee?.toLowerCase() === currentUserName.toLowerCase();

          if (!matchesName) continue;
        }
      }

      items.push(rec);
    }

    return {
      items,
      connectionState: 'connected',
      ...(fallbackWarning ? {error: fallbackWarning} : {}),
    };
  },
  async fetchById(mcp, config, id) {
    const server = config.mcpServer ?? 'plain';
    const tool = pickPlainTool(mcp, server, [
      'get_thread',
      'getThread',
      'thread',
      'search_threads',
      'searchThreads',
    ]);

    const isSearch = /search/i.test(tool);
    const args = isSearch ? {query: id, limit: 5} : {threadId: id, id};
    const res = await mcp.callToolRaw(server, tool, args);

    if (!res.ok) {
      if (PLAIN_NOT_FOUND_RE.test(res.error ?? '')) return null;
      throw new Error(res.error ?? 'Failed to fetch Plain thread.');
    }

    const parsed = parseJsonLoose(res.text, res.structuredContent);

    if (isSearch) {
      const rows = extractPlainRows(parsed);

      for (const row of rows) {
        const rec = parsePlainThreadRecord(asRecord(row)?.node ?? row);

        if (
          rec &&
          (rec.externalId === id || rec.key?.toUpperCase() === id.toUpperCase())
        ) {
          return rec;
        }
      }

      return null;
    }

    return parsePlainThreadRecord(parsed, id);
  },
  async update(mcp, config, item, patch) {
    const server = config.mcpServer ?? 'plain';
    const statusId =
      patch.statusId ??
      (patch.completed === true
        ? 'DONE'
        : patch.completed === false
          ? 'TODO'
          : undefined);

    if (!statusId) return;
    const upper = statusId.toUpperCase();
    const candidates =
      upper === 'DONE'
        ? [
            'change_thread_status',
            'changeThreadStatus',
            'update_thread_status',
            'mark_thread_as_done',
          ]
        : [
            'change_thread_status',
            'changeThreadStatus',
            'update_thread_status',
            ...(upper === 'TODO'
              ? ['mark_thread_as_todo', 'markThreadAsTodo']
              : ['snooze_thread', 'snoozeThread']),
          ];

    const tool = pickPlainTool(mcp, server, candidates);
    const res = await mcp.callToolRaw(server, tool, {
      threadId: item.externalId,
      status: upper,
    });

    if (!res.ok) throw new Error(res.error ?? 'Failed to update Plain thread.');
    const next = plainStatusOption(statusId);

    return {remoteStatus: next, completed: next.type === 'completed'};
  },
  async postComment(mcp, config, item, body) {
    const server = config.mcpServer ?? 'plain';
    // Never fall back to customer-facing reply tools; only internal note tools are safe.
    const noteCandidates = ['add_note', 'create_note', 'addNote', 'createNote'];
    const serverTools = mcp.server(server)?.tools ?? [];
    const tool =
      serverTools.length > 0
        ? findPlainTool(mcp, server, noteCandidates)
        : noteCandidates[0]!;

    if (!tool) {
      return {
        ok: false,
        error: 'Plain MCP server does not expose an internal note tool.',
      };
    }

    const res = await mcp.callToolRaw(server, tool, {
      threadId: item.externalId,
      text: body,
      markdown: body,
    });

    return res.ok
      ? {ok: true}
      : {ok: false, error: res.error ?? 'Failed to post note to Plain thread.'};
  },
};

export const TODO_ADAPTERS: Record<TodoSourceId, TodoAdapter> = {
  local: localAdapter,
  todoist: todoistAdapter,
  reminders: remindersAdapter,
  linear: linearAdapter,
  plain: plainAdapter,
  github: githubAdapter,
  notion: notionAdapter,
  gmail: gmailAdapter,
};
