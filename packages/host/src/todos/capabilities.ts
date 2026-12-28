import type {
  TodoCapabilities,
  TodoSourceConfig,
  TodoSourceId,
  TodoStatusOption,
} from '@n8n-werk/protocol/host-api/todos';

export const LINEAR_DEFAULT_STATUSES: TodoStatusOption[] = [
  {id: 'backlog', label: 'Backlog', type: 'backlog'},
  {id: 'todo', label: 'Todo', type: 'unstarted'},
  {id: 'in-progress', label: 'In Progress', type: 'started'},
  {id: 'in-review', label: 'In Review', type: 'started'},
  {id: 'done', label: 'Done', type: 'completed'},
  {id: 'canceled', label: 'Canceled', type: 'canceled'},
];

export const NOTION_DEFAULT_STATUSES: TodoStatusOption[] = [
  {id: 'not-started', label: 'Not started', type: 'unstarted'},
  {id: 'in-progress', label: 'In progress', type: 'started'},
  {id: 'done', label: 'Done', type: 'completed'},
];

export const PLAIN_DEFAULT_STATUSES: TodoStatusOption[] = [
  {id: 'TODO', label: 'Todo', type: 'unstarted'},
  {id: 'SNOOZED', label: 'Snoozed', type: 'backlog'},
  {id: 'DONE', label: 'Done', type: 'completed'},
];

export const SOURCE_META: Record<
  TodoSourceId,
  {
    label: string;
    mcpServer?: string;
    capabilities: TodoCapabilities;
    defaultConfig: TodoSourceConfig;
  }
> = {
  local: {
    label: 'Boxy',
    capabilities: {
      archetype: 'personal',
      completionMode: 'checkbox',
      syncsWhen: true,
      editableFields: {title: true, notes: true},
      canCreate: true,
      canDelete: true,
      commentPolicy: 'none',
      checklistMode: 'synced',
    },
    defaultConfig: {
      id: 'local',
      enabled: true,
    },
  },
  todoist: {
    label: 'Todoist',
    mcpServer: 'todoist',
    capabilities: {
      archetype: 'personal',
      completionMode: 'checkbox',
      syncsWhen: true,
      editableFields: {title: true, notes: true},
      canCreate: true,
      canDelete: true,
      commentPolicy: 'auto-optional',
      checklistMode: 'synced',
    },
    defaultConfig: {
      id: 'todoist',
      enabled: true,
      mcpServer: 'todoist',
      scope: 'all',
      commentMode: 'manual',
      autoRunSection: null,
    },
  },
  reminders: {
    label: 'Apple Reminders',
    capabilities: {
      archetype: 'personal',
      completionMode: 'checkbox',
      syncsWhen: true,
      editableFields: {title: true, notes: true},
      canCreate: true,
      canDelete: true,
      commentPolicy: 'none',
      checklistMode: 'local-only',
    },
    defaultConfig: {
      id: 'reminders',
      enabled: false,
      defaultList: 'Reminders',
    },
  },
  linear: {
    label: 'Linear',
    mcpServer: 'linear',
    capabilities: {
      archetype: 'tracker',
      completionMode: 'workflow',
      syncsWhen: false,
      editableFields: {title: false, notes: false},
      canCreate: false,
      canDelete: false,
      commentPolicy: 'draft-then-post',
      checklistMode: 'local-only',
      statusOptions: LINEAR_DEFAULT_STATUSES,
    },
    defaultConfig: {
      id: 'linear',
      enabled: true,
      mcpServer: 'linear',
      scope: 'assigned-to-me',
      commentMode: 'manual',
    },
  },
  plain: {
    label: 'Plain',
    mcpServer: 'plain',
    capabilities: {
      archetype: 'triage',
      completionMode: 'workflow',
      syncsWhen: false,
      editableFields: {title: false, notes: false},
      canCreate: false,
      canDelete: false,
      commentPolicy: 'draft-then-post',
      checklistMode: 'local-only',
      statusOptions: PLAIN_DEFAULT_STATUSES,
    },
    defaultConfig: {
      id: 'plain',
      enabled: true,
      mcpServer: 'plain',
      scope: 'assigned-to-me',
      commentMode: 'manual',
    },
  },
  github: {
    label: 'GitHub',
    mcpServer: 'github',
    capabilities: {
      archetype: 'tracker',
      completionMode: 'dismiss',
      syncsWhen: false,
      editableFields: {title: false, notes: false},
      canCreate: false,
      canDelete: false,
      commentPolicy: 'draft-then-post',
      checklistMode: 'local-only',
    },
    defaultConfig: {
      id: 'github',
      enabled: false,
      mcpServer: 'github',
      scope: 'review-and-assigned',
      commentMode: 'manual',
    },
  },
  notion: {
    label: 'Notion',
    mcpServer: 'notion',
    capabilities: {
      archetype: 'tracker',
      completionMode: 'workflow',
      syncsWhen: false,
      editableFields: {title: false, notes: false},
      canCreate: false,
      canDelete: false,
      commentPolicy: 'none',
      checklistMode: 'local-only',
      statusOptions: NOTION_DEFAULT_STATUSES,
    },
    defaultConfig: {
      id: 'notion',
      enabled: false,
      mcpServer: 'notion',
      scope: 'assigned-to-me',
    },
  },
  gmail: {
    label: 'Gmail',
    mcpServer: 'gmail',
    capabilities: {
      archetype: 'triage',
      completionMode: 'dismiss',
      syncsWhen: false,
      editableFields: {title: false, notes: false},
      canCreate: false,
      canDelete: false,
      commentPolicy: 'draft-then-post',
      checklistMode: 'local-only',
    },
    defaultConfig: {
      id: 'gmail',
      enabled: false,
      mcpServer: 'gmail',
      scope: 'is:starred',
      commentMode: 'manual',
    },
  },
};

export const ALL_SOURCE_IDS: readonly TodoSourceId[] = [
  'local',
  'todoist',
  'reminders',
  'linear',
  'plain',
  'github',
  'notion',
  'gmail',
];
