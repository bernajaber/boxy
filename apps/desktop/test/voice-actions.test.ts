import assert from 'node:assert/strict';
import {test} from 'node:test';

import {
  describeAnswer,
  type Question,
  QuestionAnswer,
} from '@n8n-werk/protocol';

import {
  getActiveEditorSelection,
  setActiveEditorSelection,
  subscribeActiveEditorSelection,
} from '../src/renderer/src/features/voice/active-selection.ts';
import {
  executeVoiceTool,
  findBestByName,
  resolveSettingsTab,
  toQuestionAnswers,
} from '../src/renderer/src/features/voice/voice-actions.ts';
import {
  buildVoiceContextUpdate,
  buildVoiceInstructions,
  describeVoiceToolCall,
  getVoiceActiveContextKey,
} from '../src/renderer/src/features/voice/voice-tools.ts';
import type {
  VoiceAppBridge,
  VoiceAppSnapshot,
} from '../src/renderer/src/features/voice/voice-types.ts';

function makeSnapshot(
  overrides: Partial<VoiceAppSnapshot> = {},
): VoiceAppSnapshot {
  return {
    activeProjectId: 'p1',
    activeProjectName: 'rokura',
    activeThreadId: 't1',
    activeThreadTitle: 'Voice memo',
    activeThreadRunning: false,
    activeView: 'conversation',
    sidebarOpen: true,
    panelOpen: false,
    panelTab: 'changes',
    panelDock: 'right',
    modelId: 'm1',
    modelName: 'Claude Opus 4.6',
    effort: 'medium',
    policy: 'ask',
    network: 'full',
    changesCount: 2,
    openTabs: [
      {id: 'tab-1', title: 'voice-hud.tsx', kind: 'file', active: false},
      {id: 'tab-2', title: 'Terminal', kind: 'terminal', active: true},
    ],
    capabilities: {
      canNewWorktree: true,
      canManageWorktrees: true,
      canOpenChanges: true,
      canOpenTodos: true,
      canOpenTerminal: true,
      canExport: true,
      canFork: true,
      hasActiveThread: true,
      isArchived: false,
    },
    pendingApproval: null,
    projects: [
      {id: 'p1', name: 'rokura'},
      {id: 'p2', name: 'n8n-cloud'},
    ],
    threads: [
      {
        id: 't1',
        title: 'Voice memo',
        projectId: 'p1',
        projectName: 'rokura',
        status: 'idle',
        unread: false,
        failed: false,
        updatedAt: 200,
      },
      {
        id: 't2',
        title: 'Fix auth middleware',
        projectId: 'p2',
        projectName: 'n8n-cloud',
        status: 'waiting',
        unread: true,
        failed: false,
        updatedAt: 100,
      },
      {
        id: 't3',
        title: 'Deploy staging pipeline',
        projectId: 'p2',
        projectName: 'n8n-cloud',
        status: 'idle',
        unread: false,
        failed: true,
        updatedAt: 50,
      },
    ],
    bots: [{id: 'b1', name: 'Research Bot', threadId: 'bt1', status: 'idle'}],
    models: [
      {id: 'm1', name: 'Claude Opus 4.6', efforts: ['low', 'medium', 'high']},
      {id: 'm2', name: 'GPT-5.2', efforts: ['low', 'medium', 'high']},
    ],
    ...overrides,
  };
}

function makeBridge(snapshot: VoiceAppSnapshot) {
  const calls: Array<{fn: string; args: unknown}> = [];
  const bridge: VoiceAppBridge = {
    getSnapshot: () => snapshot,
    openThread: id => {
      calls.push({fn: 'openThread', args: id});
    },
    searchThreads: async query => {
      calls.push({fn: 'searchThreads', args: query});

      return query.includes('billing')
        ? [
            {
              id: 't99',
              title: 'Billing webhooks cleanup',
              projectId: 'p2',
              projectName: 'n8n-cloud',
              status: 'idle',
              unread: false,
              failed: false,
              updatedAt: 10,
            },
          ]
        : [];
    },
    newThread: opts => {
      calls.push({fn: 'newThread', args: opts});
    },
    manageThread: opts => {
      calls.push({fn: 'manageThread', args: opts});
    },
    newWorktree: pid => {
      calls.push({fn: 'newWorktree', args: pid});
    },
    manageWorktrees: pid => {
      calls.push({fn: 'manageWorktrees', args: pid});
    },
    switchProject: pid => {
      calls.push({fn: 'switchProject', args: pid});
    },
    sendMessage: opts => {
      calls.push({fn: 'sendMessage', args: opts});
    },
    stopTurn: threadId => {
      calls.push({fn: 'stopTurn', args: threadId ?? null});
    },
    readThread: limit => {
      calls.push({fn: 'readThread', args: limit});

      return {
        title: snapshot.activeThreadTitle,
        running: snapshot.activeThreadRunning,
        status: 'idle',
        messages: [
          {role: 'user', text: 'Run tests'},
          {role: 'assistant', text: 'All 12 tests passed.'},
        ],
        pendingApproval: snapshot.pendingApproval,
        changesCount: snapshot.changesCount ?? 0,
      };
    },
    respondToApproval: opts => {
      calls.push({fn: 'respondToApproval', args: opts});
    },
    answerQuestion: opts => {
      calls.push({fn: 'answerQuestion', args: opts});
    },
    navigateView: opts => {
      calls.push({fn: 'navigateView', args: opts});
    },
    controlUi: opts => {
      calls.push({fn: 'controlUi', args: opts});
    },
    openBot: (botId, message) => {
      calls.push({fn: 'openBot', args: {botId, message}});
    },
    setModel: opts => {
      calls.push({fn: 'setModel', args: opts});
    },
    updateSettings: opts => {
      calls.push({fn: 'updateSettings', args: opts});
    },
    endVoiceSession: () => {
      calls.push({fn: 'endVoiceSession', args: null});
    },
  };

  return {bridge, calls};
}

test('findBestByName matches exact IDs, prefixes, substrings, and token overlap', () => {
  const items = [
    {id: 't1', label: 'Fix auth middleware'},
    {id: 't2', label: 'Billing webhooks refactor'},
  ];

  assert.equal(
    findBestByName(
      items,
      't2',
      i => i.id,
      i => i.label,
    )?.id,
    't2',
  );

  assert.equal(
    findBestByName(
      items,
      'auth',
      i => i.id,
      i => i.label,
    )?.id,
    't1',
  );

  assert.equal(
    findBestByName(
      items,
      'webhooks billing',
      i => i.id,
      i => i.label,
    )?.id,
    't2',
  );

  assert.equal(
    findBestByName(
      items,
      'nonexistent',
      i => i.id,
      i => i.label,
    ),
    undefined,
  );
});

test('resolveSettingsTab maps real tabs and conversational aliases', () => {
  assert.equal(resolveSettingsTab('editor'), 'editor');
  assert.equal(resolveSettingsTab('general'), 'editor');
  assert.equal(resolveSettingsTab('account'), 'cloud');
  assert.equal(resolveSettingsTab('integrations'), 'mcp');
  assert.equal(resolveSettingsTab('about'), 'updates');
  assert.equal(resolveSettingsTab('permissions'), 'agent');
  assert.equal(resolveSettingsTab('nonexistent'), undefined);
});

test('switch_thread supports waiting, failed, unread, direction, and host search fallback', async () => {
  const {bridge, calls} = makeBridge(makeSnapshot());

  const r1 = await executeVoiceTool('switch_thread', {waiting: true}, bridge);
  assert.equal(r1.ok, true);
  assert.deepEqual(calls[0], {fn: 'openThread', args: 't2'});

  const r2 = await executeVoiceTool('switch_thread', {failed: true}, bridge);
  assert.equal(r2.ok, true);
  assert.deepEqual(calls[1], {fn: 'openThread', args: 't3'});

  const r3 = await executeVoiceTool(
    'switch_thread',
    {direction: 'next'},
    bridge,
  );

  assert.equal(r3.ok, true);
  assert.deepEqual(calls[2], {fn: 'openThread', args: 't2'});

  const r4 = await executeVoiceTool(
    'switch_thread',
    {query: 'billing'},
    bridge,
  );

  assert.equal(r4.ok, true);
  assert.deepEqual(calls[3], {fn: 'searchThreads', args: 'billing'});
  assert.deepEqual(calls[4], {fn: 'openThread', args: 't99'});

  const r5 = await executeVoiceTool(
    'switch_thread',
    {query: 'completely missing'},
    bridge,
  );

  assert.equal(r5.ok, false);
  assert.ok(r5.detail && r5.detail.includes('Try one of:'));
  assert.ok(Array.isArray(r5.data?.suggestions));
});

test('search_threads and read_thread return structured conversational context', async () => {
  const {bridge} = makeBridge(makeSnapshot());

  const searchRes = await executeVoiceTool(
    'search_threads',
    {status: 'failed'},
    bridge,
  );

  assert.equal(searchRes.ok, true);
  assert.equal(
    ((searchRes.data?.matches as unknown[] | undefined) ?? []).length,
    1,
  );

  const readRes = await executeVoiceTool('read_thread', {limit: 4}, bridge);
  assert.equal(readRes.ok, true);
  assert.equal(readRes.summary, 'Read "Voice memo"');
});

test('manage_thread validates inputs and invokes bridge', async () => {
  const {bridge, calls} = makeBridge(makeSnapshot());

  const missingTitle = await executeVoiceTool(
    'manage_thread',
    {action: 'rename'},
    bridge,
  );

  assert.equal(missingTitle.ok, false);
  assert.ok(missingTitle.detail);

  const renamed = await executeVoiceTool(
    'manage_thread',
    {action: 'rename', title: 'Voice polish'},
    bridge,
  );

  assert.equal(renamed.ok, true);
  assert.deepEqual(calls[0], {
    fn: 'manageThread',
    args: {action: 'rename', threadId: 't1', title: 'Voice polish'},
  });
});

test('new_thread creates worktree thread with prompt in named project', async () => {
  const {bridge, calls} = makeBridge(makeSnapshot());
  const res = await executeVoiceTool(
    'new_thread',
    {project: 'n8n-cloud', fresh_worktree: true, prompt: 'Run the test suite'},
    bridge,
  );

  assert.equal(res.ok, true);
  assert.deepEqual(calls[0], {
    fn: 'newThread',
    args: {
      projectId: 'p2',
      freshWorktree: true,
      prompt: 'Run the test suite',
    },
  });
});

test('respond_to_approval approves pending tool approval and suggests waiting thread when none pending', async () => {
  const empty = makeBridge(makeSnapshot());
  const noneRes = await executeVoiceTool(
    'respond_to_approval',
    {approved: true},
    empty.bridge,
  );

  assert.equal(noneRes.ok, false);
  assert.ok(noneRes.detail?.includes('Fix auth middleware'));

  const withApproval = makeBridge(
    makeSnapshot({
      pendingApproval: {
        id: 'req-1',
        kind: 'tool',
        summary: 'Run command: pnpm test',
      },
    }),
  );

  const okRes = await executeVoiceTool(
    'respond_to_approval',
    {approved: true, remember: true},
    withApproval.bridge,
  );

  assert.equal(okRes.ok, true);
  assert.deepEqual(withApproval.calls[0], {
    fn: 'respondToApproval',
    args: {requestId: 'req-1', approved: true, note: undefined, remember: true},
  });

  // String "false" from model tool calls must be parsed as false, not Boolean("false") === true.
  const rejectRes = await executeVoiceTool(
    'respond_to_approval',
    {approved: 'false', remember: 'false'},
    withApproval.bridge,
  );

  assert.equal(rejectRes.ok, true);
  assert.equal(rejectRes.summary, 'Rejected');
  assert.deepEqual(withApproval.calls[1], {
    fn: 'respondToApproval',
    args: {
      requestId: 'req-1',
      approved: false,
      note: undefined,
      remember: false,
    },
  });
});

test('get_app_state returns capabilities and manage_thread unarchive forwards archived thread ref', async () => {
  const {bridge, calls} = makeBridge(makeSnapshot());
  const stateRes = await executeVoiceTool('get_app_state', {}, bridge);
  assert.equal(stateRes.ok, true);
  assert.ok(stateRes.data?.capabilities);

  const unarchiveRes = await executeVoiceTool(
    'manage_thread',
    {action: 'unarchive', thread: 'Billing'},
    bridge,
  );

  assert.equal(unarchiveRes.ok, true);
  assert.deepEqual(calls[0], {
    fn: 'manageThread',
    args: {
      action: 'unarchive',
      threadId: 'Billing',
      title: undefined,
    },
  });
});

test('manage_thread delete requires exact match and explicit confirmation', async () => {
  const {bridge, calls} = makeBridge(makeSnapshot());

  const fuzzyRes = await executeVoiceTool(
    'manage_thread',
    {action: 'delete', thread: 'Fix auth', confirmed: true},
    bridge,
  );

  assert.equal(fuzzyRes.ok, false);
  assert.equal(calls.length, 0);

  const unconfirmedRes = await executeVoiceTool(
    'manage_thread',
    {action: 'delete', thread: 'Fix auth middleware'},
    bridge,
  );

  assert.equal(unconfirmedRes.ok, false);
  assert.equal(calls.length, 0);

  const confirmedRes = await executeVoiceTool(
    'manage_thread',
    {action: 'delete', thread: 'Fix auth middleware', confirmed: true},
    bridge,
  );

  assert.equal(confirmedRes.ok, true);
  assert.deepEqual(calls[0], {
    fn: 'manageThread',
    args: {action: 'delete', threadId: 't2', title: undefined},
  });
});

test('navigate_view validates capabilities and resolves settings aliases', async () => {
  const noChanges = makeBridge(
    makeSnapshot({
      capabilities: {
        canNewWorktree: false,
        canManageWorktrees: false,
        canOpenChanges: false,
        canOpenTodos: false,
        canOpenTerminal: true,
        canExport: true,
        canFork: false,
        hasActiveThread: true,
        isArchived: false,
      },
    }),
  );

  const changesRes = await executeVoiceTool(
    'navigate_view',
    {view: 'changes'},
    noChanges.bridge,
  );

  assert.equal(changesRes.ok, false);
  assert.ok(changesRes.detail?.includes('no uncommitted'));

  const todosRes = await executeVoiceTool(
    'navigate_view',
    {view: 'todos'},
    noChanges.bridge,
  );

  assert.equal(todosRes.ok, false);
  assert.ok(todosRes.detail?.includes('Feature flags'));

  const aliasRes = await executeVoiceTool(
    'navigate_view',
    {view: 'settings', settings_tab: 'general'},
    noChanges.bridge,
  );

  assert.equal(aliasRes.ok, true);
  assert.deepEqual(noChanges.calls[0], {
    fn: 'navigateView',
    args: {view: 'settings', settingsTab: 'editor', projectId: undefined},
  });

  const modsRes = await executeVoiceTool(
    'navigate_view',
    {view: 'settings', settings_tab: 'mods'},
    noChanges.bridge,
  );

  assert.equal(modsRes.ok, true);
  assert.deepEqual(noChanges.calls[1], {
    fn: 'navigateView',
    args: {view: 'settings', settingsTab: 'mods', projectId: undefined},
  });

  const modsDisabled = makeBridge(
    makeSnapshot({
      capabilities: {
        canNewWorktree: false,
        canManageWorktrees: false,
        canOpenChanges: false,
        canOpenTodos: false,
        canOpenMods: false,
        canOpenTerminal: false,
        canExport: false,
        canFork: false,
        hasActiveThread: true,
        isArchived: false,
      },
    }),
  );

  const modsBlocked = await executeVoiceTool(
    'navigate_view',
    {view: 'settings', settings_tab: 'mods'},
    modsDisabled.bridge,
  );

  assert.equal(modsBlocked.ok, false);
  assert.match(
    modsBlocked.detail ?? '',
    /Enable Mods under Settings → Feature flags/,
  );

  assert.equal(modsDisabled.calls.length, 0);

  const voiceRes = await executeVoiceTool(
    'navigate_view',
    {view: 'settings', settings_tab: 'voice'},
    noChanges.bridge,
  );

  assert.equal(voiceRes.ok, true);
  assert.deepEqual(noChanges.calls[2], {
    fn: 'navigateView',
    args: {view: 'settings', settingsTab: 'models', projectId: undefined},
  });

  assert.equal(resolveSettingsTab('microphone'), 'models');
  assert.equal(resolveSettingsTab('speech'), 'models');
  assert.equal(resolveSettingsTab('mods'), 'mods');
});

test('navigate_view, control_ui, open_bot, set_model, and update_settings invoke bridge cleanly', async () => {
  const {bridge, calls} = makeBridge(makeSnapshot());

  await executeVoiceTool(
    'navigate_view',
    {view: 'settings', settings_tab: 'models'},
    bridge,
  );

  await executeVoiceTool(
    'control_ui',
    {action: 'open_browser', url: 'https://example.com'},
    bridge,
  );

  await executeVoiceTool(
    'control_ui',
    {action: 'switch_tab', tab: 'voice-hud'},
    bridge,
  );

  await executeVoiceTool(
    'open_bot',
    {bot: 'research', message: 'Check Linear'},
    bridge,
  );

  await executeVoiceTool(
    'set_model',
    {model: 'gpt-5', effort: 'high', subagent_model: 'default'},
    bridge,
  );

  await executeVoiceTool(
    'update_settings',
    {policy: 'auto', theme: 'dark'},
    bridge,
  );

  assert.deepEqual(calls, [
    {
      fn: 'navigateView',
      args: {view: 'settings', settingsTab: 'models', projectId: undefined},
    },
    {
      fn: 'controlUi',
      args: {
        action: 'open_browser',
        url: 'https://example.com',
        path: undefined,
        tab: undefined,
        panelTab: undefined,
      },
    },
    {
      fn: 'controlUi',
      args: {
        action: 'switch_tab',
        url: undefined,
        path: undefined,
        tab: 'voice-hud',
        panelTab: undefined,
      },
    },
    {
      fn: 'openBot',
      args: {botId: 'b1', message: 'Check Linear'},
    },
    {
      fn: 'setModel',
      args: {
        modelId: 'm2',
        effort: 'high',
        subagentModelId: null,
        subagentEffort: undefined,
      },
    },
    {
      fn: 'updateSettings',
      args: {policy: 'auto', network: undefined, theme: 'dark'},
    },
  ]);
});

test('describeVoiceToolCall returns friendly in-flight status messages', () => {
  assert.equal(
    describeVoiceToolCall('navigate_view', {
      view: 'settings',
      settings_tab: 'models',
    }),
    'Opening settings (models)...',
  );

  assert.equal(
    describeVoiceToolCall('switch_thread', {waiting: true}),
    'Finding a waiting thread...',
  );

  assert.equal(
    describeVoiceToolCall('read_thread', {}),
    'Reading this thread...',
  );

  assert.equal(
    describeVoiceToolCall('navigate_view', {view: 'new_artifact'}),
    'Opening a new artifact...',
  );

  assert.equal(
    describeVoiceToolCall('control_ui', {
      action: 'set_panel_tab',
      panel_tab: 'changes',
    }),
    'Opening changes panel...',
  );

  assert.equal(
    describeVoiceToolCall('control_ui', {action: 'set_panel_tab'}),
    'Switching side panel tab...',
  );

  assert.equal(
    describeVoiceToolCall('control_ui', {action: 'toggle_sidebar'}),
    'Toggling sidebar...',
  );

  assert.equal(
    describeVoiceToolCall('control_ui', {action: 'go_back'}),
    'Going back...',
  );

  assert.equal(
    describeVoiceToolCall('control_ui', {action: 'go_forward'}),
    'Going forward...',
  );

  assert.equal(
    describeVoiceToolCall('control_ui', {action: 'focus_other_pane'}),
    'Switching pane...',
  );
});

test('buildVoiceInstructions and buildVoiceContextUpdate surface active view, tab, thread, and bot', () => {
  const snap = makeSnapshot({
    activeView: 'conversation',
    activeViewDetail: 'bot: Research Bot',
    activeBot: {id: 'b1', name: 'Research Bot'},
    activeTab: {
      id: 'tab-1',
      title: 'voice-hud.tsx',
      kind: 'file',
      active: true,
      detail: 'apps/desktop/src/renderer/src/features/voice/voice-hud.tsx',
      unsaved: true,
    },
    openTabs: [
      {
        id: 'tab-1',
        title: 'voice-hud.tsx',
        kind: 'file',
        active: true,
        detail: 'apps/desktop/src/renderer/src/features/voice/voice-hud.tsx',
        unsaved: true,
      },
      {
        id: 'tab-2',
        title: 'Terminal',
        kind: 'terminal',
        active: false,
        detail: '~/Projects/rokura',
      },
    ],
  });

  const instructions = buildVoiceInstructions(snap, false);
  assert.ok(
    instructions.includes('Active view/page: conversation (bot: Research Bot)'),
  );

  assert.ok(
    instructions.includes(
      'Active tab: "voice-hud.tsx" (file, apps/desktop/src/renderer/src/features/voice/voice-hud.tsx, unsaved)',
    ),
  );

  assert.ok(
    instructions.includes(
      'Active thread: Voice memo (t1, running: false) [bot: Research Bot]',
    ),
  );

  const update = buildVoiceContextUpdate(snap);
  assert.ok(update.includes('view=conversation (bot: Research Bot)'));
  assert.ok(update.includes('tab="voice-hud.tsx"'));
  assert.ok(update.includes('bot "Research Bot"'));
});

test('getVoiceActiveContextKey changes on focus shifts and ignores background list churn', () => {
  const base = makeSnapshot({
    activeTab: {id: 'tab-2', title: 'Terminal', kind: 'terminal', active: true},
  });

  const sameFocusDifferentThreads = makeSnapshot({
    activeTab: {id: 'tab-2', title: 'Terminal', kind: 'terminal', active: true},
    threads: base.threads.slice(0, 1),
  });

  assert.equal(
    getVoiceActiveContextKey(base),
    getVoiceActiveContextKey(sameFocusDifferentThreads),
  );

  const differentTab = makeSnapshot({
    activeTab: {
      id: 'tab-1',
      title: 'voice-hud.tsx',
      kind: 'file',
      active: true,
      detail: 'apps/desktop/src/renderer/src/features/voice/voice-hud.tsx',
    },
  });

  assert.notEqual(
    getVoiceActiveContextKey(base),
    getVoiceActiveContextKey(differentTab),
  );

  const differentView = makeSnapshot({
    activeView: 'settings:models',
    activeTab: null,
  });

  assert.notEqual(
    getVoiceActiveContextKey(base),
    getVoiceActiveContextKey(differentView),
  );
});

test('get_app_state and send_message include active context and guard archived threads', async () => {
  const snap = makeSnapshot({
    activeView: 'changes',
    activeViewDetail: '2 files',
    activeTab: {
      id: 'page:changes',
      title: 'Code Review',
      kind: 'page',
      active: true,
    },
    capabilities: {
      canNewWorktree: true,
      canManageWorktrees: true,
      canOpenChanges: true,
      canOpenTodos: true,
      canOpenTerminal: true,
      canExport: true,
      canFork: true,
      hasActiveThread: true,
      isArchived: true,
    },
  });

  const {bridge} = makeBridge(snap);
  const stateRes = await executeVoiceTool('get_app_state', {}, bridge);
  assert.equal(stateRes.ok, true);
  assert.equal(stateRes.data?.activeView, 'changes');
  assert.equal(stateRes.data?.activeViewDetail, '2 files');
  assert.deepEqual(stateRes.data?.activeTab, {
    id: 'page:changes',
    title: 'Code Review',
    kind: 'page',
    detail: undefined,
    unsaved: undefined,
  });

  const archivedSend = await executeVoiceTool(
    'send_message',
    {text: 'Please fix this'},
    bridge,
  );

  assert.equal(archivedSend.ok, false);
  assert.match(archivedSend.summary, /archived/i);
});

test('buildVoiceInstructions defaults to silent HUD mode without spoken preambles and keeps spoken mode snappy', () => {
  const snap = makeSnapshot();
  const silent = buildVoiceInstructions(snap);
  assert.match(silent, /Spoken replies are OFF \(silent HUD mode\)/);
  assert.match(
    silent,
    /do not speak aloud or emit conversational\/spoken-style preambles/i,
  );

  const spoken = buildVoiceInstructions(snap, true);
  assert.match(
    spoken,
    /Spoken replies are ON: speak briskly and keep replies snappy/,
  );
});

test('split panes, editor selection, and composer tray surface in instructions, updates, and focus key', () => {
  const base = makeSnapshot({
    activeTab: {id: 'chat', title: 'Chat', kind: 'chat', active: true},
  });

  const rich = makeSnapshot({
    activeTab: {id: 'chat', title: 'Chat', kind: 'chat', active: true},
    visibleTabs: [
      {id: 'chat', title: 'Chat', kind: 'chat', active: true},
      {
        id: 'tab-1',
        title: 'app.tsx',
        kind: 'file',
        active: false,
        detail: 'apps/desktop/src/renderer/src/app/app.tsx',
      },
    ],
    activeSelection: {
      path: 'apps/desktop/src/renderer/src/app/app.tsx',
      startLine: 40,
      endLine: 52,
      preview: 'const visibleTabs = ...',
      diff: true,
    },
    composerState: {
      hasDraft: true,
      draftPreview: 'Please simplify this',
      attachmentCount: 1,
      pendingCommentsCount: 2,
    },
  });

  assert.notEqual(
    getVoiceActiveContextKey(base),
    getVoiceActiveContextKey(rich),
  );

  const instructions = buildVoiceInstructions(rich);
  assert.ok(instructions.includes('Split view panes:'));
  assert.ok(instructions.includes('app.tsx'));
  assert.ok(
    instructions.includes(
      'Active selection: apps/desktop/src/renderer/src/app/app.tsx lines 40-52 (diff)',
    ),
  );

  assert.ok(instructions.includes('2 pending review comment(s)/quote(s)'));
  assert.ok(instructions.includes('unsent draft ("Please simplify this")'));

  const update = buildVoiceContextUpdate(rich);
  assert.ok(update.includes('visiblePanes=Chat[chat,focused] + app.tsx[file]'));
  assert.ok(
    update.includes(
      'selection=apps/desktop/src/renderer/src/app/app.tsx:40-52',
    ),
  );

  assert.ok(
    update.includes('composer=draft, 1 attachments, 2 pending comments'),
  );
});

test('read_active_tab, background read_thread, composer flags on send_message, and nav/pane control_ui', async () => {
  const snap = makeSnapshot();
  const {bridge, calls} = makeBridge(snap);
  let readTabArg: {tab?: string} | undefined;
  let readThreadArg: number | {limit?: number; threadId?: string} | undefined;

  bridge.readActiveTab = opts => {
    readTabArg = opts;

    return {
      ok: true,
      summary: 'Read app.tsx',
      data: {
        kind: 'file',
        path: 'src/app.tsx',
        excerpt: 'export function App() {}',
      },
    };
  };

  bridge.readThread = opts => {
    readThreadArg = opts;

    return {
      threadId: 't2',
      title: 'Fix login redirect',
      running: false,
      status: 'waiting',
      messages: [{role: 'assistant', text: 'Waiting on approval.'}],
      pendingApproval: null,
      changesCount: 1,
    };
  };

  const tabRes = await executeVoiceTool(
    'read_active_tab',
    {tab: 'app.tsx'},
    bridge,
  );

  assert.equal(tabRes.ok, true);
  assert.deepEqual(readTabArg, {tab: 'app.tsx'});
  assert.equal(
    describeVoiceToolCall('read_active_tab', {tab: 'app.tsx'}),
    'Reading app.tsx...',
  );

  const bgRead = await executeVoiceTool(
    'read_thread',
    {query: 'auth middleware', limit: 4},
    bridge,
  );

  assert.equal(bgRead.ok, true);
  assert.deepEqual(readThreadArg, {limit: 4, threadId: 't2'});
  assert.equal(
    describeVoiceToolCall('read_thread', {query: 'auth middleware'}),
    'Reading "auth middleware"...',
  );

  const missingBg = await executeVoiceTool(
    'read_thread',
    {query: 'nonexistent xyz thread'},
    bridge,
  );

  assert.equal(missingBg.ok, false);

  const sendRes = await executeVoiceTool(
    'send_message',
    {
      text: 'Apply these',
      include_pending_comments: true,
      include_draft: true,
    },
    bridge,
  );

  assert.equal(sendRes.ok, true);
  const sendCall = calls.find(c => c.fn === 'sendMessage');
  assert.deepEqual(sendCall?.args, {
    text: 'Apply these',
    threadId: undefined,
    mode: undefined,
    includePendingComments: true,
    includeDraft: true,
  });

  const paneRes = await executeVoiceTool(
    'control_ui',
    {action: 'focus_other_pane'},
    bridge,
  );

  assert.equal(paneRes.ok, true);
  assert.equal(paneRes.summary, 'Focused other pane');

  const backRes = await executeVoiceTool(
    'control_ui',
    {action: 'go_back'},
    bridge,
  );

  assert.equal(backRes.ok, true);
  assert.equal(backRes.summary, 'Went back');

  const fwdRes = await executeVoiceTool(
    'control_ui',
    {action: 'go_forward'},
    bridge,
  );

  assert.equal(fwdRes.ok, true);
  assert.equal(fwdRes.summary, 'Went forward');
});

test('active editor selection store updates, clips, deduplicates, and notifies subscribers', () => {
  let notifications = 0;
  const off = subscribeActiveEditorSelection(() => {
    notifications++;
  });

  setActiveEditorSelection(null);
  const startNotifications = notifications;

  setActiveEditorSelection({
    path: 'src/index.ts',
    startLine: 10,
    endLine: 15,
    text: 'const x = 1;',
  });

  assert.equal(notifications, startNotifications + 1);
  assert.equal(getActiveEditorSelection()?.path, 'src/index.ts');
  assert.equal(getActiveEditorSelection()?.startLine, 10);

  // Deduplicate identical selection
  setActiveEditorSelection({
    path: 'src/index.ts',
    startLine: 10,
    endLine: 15,
    text: 'const x = 1;',
  });

  assert.equal(notifications, startNotifications + 1);

  setActiveEditorSelection(null);
  assert.equal(getActiveEditorSelection(), null);
  assert.equal(notifications, startNotifications + 2);
  off();
});

test('utterance turn anchor routes implicit voice actions to the thread/project where speech started', async () => {
  const startedOnA = makeSnapshot({
    activeProjectId: 'p1',
    activeProjectName: 'rokura',
    activeThreadId: 't1',
    activeThreadTitle: 'Voice memo',
    activeThreadRunning: true,
    pendingApproval: {
      id: 'req-a',
      kind: 'tool',
      summary: 'Run tests',
    },
  });

  const movedToB = makeSnapshot({
    activeProjectId: 'p2',
    activeProjectName: 'n8n-cloud',
    activeThreadId: 't2',
    activeThreadTitle: 'Fix auth middleware',
    activeThreadRunning: false,
    pendingApproval: null,
  });

  const {bridge, calls} = makeBridge(movedToB);
  bridge.getTurnSnapshot = () => startedOnA;

  // send_message without explicit thread goes to t1 (where user started speaking)
  const sendRes = await executeVoiceTool(
    'send_message',
    {text: 'Ship it'},
    bridge,
  );

  assert.equal(sendRes.ok, true);
  assert.match(sendRes.summary, /to Voice memo/);
  assert.deepEqual(calls.find(c => c.fn === 'sendMessage')?.args, {
    text: 'Ship it',
    threadId: 't1',
    mode: undefined,
  });

  // Explicit thread name still overrides the turn anchor
  const explicitSend = await executeVoiceTool(
    'send_message',
    {text: 'Check auth', thread: 'Fix auth middleware'},
    bridge,
  );

  assert.equal(explicitSend.ok, true);
  assert.equal(
    (calls.filter(c => c.fn === 'sendMessage')[1]?.args as {threadId?: string})
      ?.threadId,
    't2',
  );

  // stop_turn stops t1
  const stopRes = await executeVoiceTool('stop_turn', {}, bridge);
  assert.equal(stopRes.ok, true);
  assert.equal(calls.find(c => c.fn === 'stopTurn')?.args, 't1');

  // respond_to_approval targets t1's approval
  const approveRes = await executeVoiceTool(
    'respond_to_approval',
    {approved: true},
    bridge,
  );

  assert.equal(approveRes.ok, true);
  assert.deepEqual(calls.find(c => c.fn === 'respondToApproval')?.args, {
    requestId: 'req-a',
    approved: true,
    note: undefined,
    remember: false,
    threadId: 't1',
  });

  // manage_thread without explicit thread targets t1
  const archiveRes = await executeVoiceTool(
    'manage_thread',
    {action: 'archive'},
    bridge,
  );

  assert.equal(archiveRes.ok, true);
  assert.deepEqual(calls.find(c => c.fn === 'manageThread')?.args, {
    action: 'archive',
    threadId: 't1',
    title: undefined,
  });

  // read_thread without explicit thread targets t1
  const readRes = await executeVoiceTool('read_thread', {}, bridge);
  assert.equal(readRes.ok, true);
  assert.deepEqual(calls.find(c => c.fn === 'readThread')?.args, {
    limit: 6,
    threadId: 't1',
  });

  // new_thread and new_worktree default to p1 (where user started speaking)
  await executeVoiceTool('new_thread', {}, bridge);
  assert.equal(
    (calls.find(c => c.fn === 'newThread')?.args as {projectId?: string})
      ?.projectId,
    'p1',
  );

  await executeVoiceTool('new_worktree', {}, bridge);
  assert.equal(calls.find(c => c.fn === 'newWorktree')?.args, 'p1');
});

/** What the agent reads for a spoken answer, after the host has parsed it. */
function heard(question: Question, answer: unknown): string | null {
  const [parsed] = toQuestionAnswers([question], [answer]).map(a =>
    QuestionAnswer.nullable().parse(a),
  );

  return describeAnswer(question, parsed);
}

test('a spoken yes or no reaches the agent', () => {
  const plain: Question = {type: 'confirm', prompt: 'Delete the branch?'};
  for (const yes of ['yes', 'Yes.', 'go ahead', 'true', true])
    assert.equal(heard(plain, yes), 'Yes', String(yes));
  for (const no of ['no', 'No.', 'nope', 'false', false])
    assert.equal(heard(plain, no), 'No', String(no));

  // Starts like a yes, but isn't one.
  assert.equal(heard(plain, 'yesterday'), null);
  assert.equal(heard(plain, ''), null);

  const labelled: Question = {
    ...plain,
    labels: ['Keep it', 'Yes, replace it'],
  };

  assert.equal(heard(labelled, 'keep it'), 'Keep it');
  assert.equal(heard(labelled, 'Yes, replace it'), 'Yes, replace it');
  assert.equal(heard(labelled, 'no'), 'Yes, replace it');
});

test('spoken choices and text reach the agent, with what matches no option as their own words', () => {
  const choice: Question = {
    type: 'choice',
    prompt: 'Which database?',
    options: [{label: 'Postgres'}, {label: 'SQLite'}, {label: 'Redis, cached'}],
  };

  assert.equal(heard(choice, 'postgres'), 'Postgres');
  assert.equal(heard(choice, 'mongo'), 'mongo');
  assert.equal(
    heard({...choice, multiple: true}, 'sqlite, postgres'),
    'SQLite, Postgres',
  );

  assert.equal(
    heard({...choice, multiple: true}, 'redis, cached'),
    'Redis, cached',
  );

  assert.equal(heard({type: 'text', prompt: 'Name?'}, 'Ada'), 'Ada');
});

test('answer_question asks again when a yes/no answer is neither, instead of losing it', async () => {
  const {bridge, calls} = makeBridge(
    makeSnapshot({
      pendingApproval: {
        id: 'q1',
        kind: 'question',
        summary: 'Replace the file?',
        questions: [
          {
            prompt: 'Replace the file?',
            type: 'confirm',
            options: ['Keep it', 'Replace it'],
          },
        ],
      },
    }),
  );

  const unclear = await executeVoiceTool(
    'answer_question',
    {answers: ['maybe later']},
    bridge,
  );

  assert.equal(unclear.ok, false);
  assert.match(unclear.detail ?? '', /yes or no/);
  assert.equal(calls.length, 0);

  const answered = await executeVoiceTool(
    'answer_question',
    {answers: ['replace it']},
    bridge,
  );

  assert.equal(answered.ok, true);
  assert.deepEqual(
    calls.map(c => c.fn),
    ['answerQuestion'],
  );
});
