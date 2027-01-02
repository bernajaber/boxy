import assert from 'node:assert/strict';
import {test} from 'node:test';

import {BotInput} from '../src/host-api/bots.ts';
import {SettingsUpdate} from '../src/host-api/inputs.ts';
import {invokes} from '../src/host-api/ipc.ts';
import {
  AdapterId,
  APP_TOOLS,
  AppProposal,
  ClientMsg,
  clipDisplayText,
  CoreEvent,
  DEFAULT_BOT_TEAM_MAX_DEPTH,
  describeProposal,
  displayText,
  MAX_BOT_TEAM_MAX_DEPTH,
  McpCatalog,
  McpCatalogEntry,
  mcpCatalogInfo,
  mcpSecretRefs,
  MIN_BOT_TEAM_MAX_DEPTH,
  PendingAction,
  toolCallSubject,
} from '../src/index.ts';

test('thread project IPC keeps the fourth argument for the parent and the fifth for the group', () => {
  const draft = invokes.newThread.args;
  assert.equal(draft.parse(['p', null, 'local', 'parent'])[3], 'parent');
  // JSON transport encodes omitted intermediate arguments as null.
  assert.equal(draft.parse(['p', null, null, null, 'g'])[4], 'g');
  assert.equal(draft.safeParse(['p', null, null, null, '']).success, false);
  const move = invokes.moveThreadToGroup.args;
  assert.equal(move.safeParse(['p', 'default', 'thread']).success, true);
  assert.equal(move.safeParse(['p', 'bad id', 'thread']).success, false);
});

test('pinThread takes a thread id and an explicit boolean', () => {
  const pin = invokes.pinThread.args;
  assert.deepEqual(pin.parse(['t', true]), ['t', true]);
  assert.equal(pin.safeParse(['t']).success, false);
  assert.equal(pin.safeParse(['t', 1]).success, false);
});

test('workspace group IPC trims names, normalizes issue keys and rejects malformed groups', () => {
  const schema = invokes.saveWorkspaceGroup.args;
  const group = {
    id: 'default',
    name: ' Home ',
    description: '',
    notes: '',
    worktreeIds: [],
    issueIds: ['cet-123'],
    taskIds: ['github:123'],
    linearProjectIds: ['P-ENG-1'],
    linearInitiativeIds: ['INIT-1'],
  };

  assert.deepEqual(schema.parse(['project', group])[1], {
    ...group,
    name: 'Home',
    issueIds: ['CET-123'],
  });

  for (const patch of [
    {name: ' '},
    {id: ''},
    {issueIds: ['bad']},
    {taskIds: [' ']},
    {worktreeIds: ['']},
    {linearProjectIds: [' ']},
    {linearInitiativeIds: [' ']},
  ]) {
    assert.equal(
      schema.safeParse(['project', {...group, ...patch}]).success,
      false,
    );
  }

  assert.deepEqual(
    invokes.groupLinearIssues.args.parse(['project', {query: ' '}]),
    ['project', {query: ''}],
  );
});

test('workspace project metadata survives IPC and remains optional for old clients', () => {
  const schema = invokes.saveWorkspaceGroup.args;
  const legacy = {
    id: 'g',
    name: 'Launch',
    description: '',
    notes: '',
    worktreeIds: [],
    issueIds: [],
    linearProjectIds: [],
  };

  const metadata = {
    icon: 'rocket',
    status: 'paused',
    priority: 'high',
    targetDate: '2027-01-15',
    archivedAt: 123,
    leadThreadId: 'thread-1',
  };

  assert.deepEqual(schema.parse(['workspace', legacy])[1], legacy);
  assert.deepEqual(schema.parse(['workspace', {...legacy, ...metadata}])[1], {
    ...legacy,
    ...metadata,
  });

  assert.equal(
    schema.safeParse([
      'workspace',
      {
        ...legacy,
        icon: null,
        status: null,
        priority: null,
        targetDate: null,
        archivedAt: null,
        leadThreadId: null,
      },
    ]).success,
    true,
  );

  const cleared = schema.parse(['workspace', {...legacy, archivedAt: null}])[1];
  assert.equal(Object.hasOwn(cleared, 'archivedAt'), true);
  assert.equal(cleared.archivedAt, undefined);
  assert.equal(
    schema.safeParse(['workspace', {...legacy, status: 'invalid'}]).success,
    false,
  );
});

test('project task starts accept direct threads or a valid new branch', () => {
  const schema = invokes.startProjectTask.args;

  for (const task of ['local:123', {issueId: 'ENG-123'}]) {
    const direct = ['p', 'g', task, null, 'Task'];
    assert.deepEqual(schema.parse(direct), direct);
  }

  const args = ['p', 'default', 'local:123', 'feat/task', 'Task'];
  assert.deepEqual(schema.parse(args), args);
  assert.equal(
    schema.safeParse(['p', 'g', '', 'branch', 'Task']).success,
    false,
  );

  assert.equal(
    schema.safeParse(['p', 'g', 't', '-bad', 'Task']).success,
    false,
  );
});

test('client messages round-trip and reject empty text', () => {
  const message = ClientMsg.parse({type: 'session.message', text: 'hello'});
  assert.deepEqual(
    ClientMsg.parse(JSON.parse(JSON.stringify(message))),
    message,
  );

  const approval = ClientMsg.parse({
    type: 'approval.respond',
    requestId: 'req-1',
    decision: 'approve',
    note: 'looks fine',
  });

  assert.equal(approval.type, 'approval.respond');
  assert.deepEqual(ClientMsg.parse({type: 'session.cancel'}), {
    type: 'session.cancel',
  });

  assert.equal(
    ClientMsg.safeParse({type: 'session.message', text: ''}).success,
    false,
  );

  assert.equal(ClientMsg.safeParse({type: 'unknown'}).success, false);
});

test("a message may be only attachments, whose ids can't name another path", () => {
  const file = {id: '3f2a.png', name: 'a.png', mediaType: 'image/png', size: 3};
  assert.ok(
    ClientMsg.safeParse({
      type: 'session.message',
      text: '',
      attachments: [file],
    }).success,
  );

  assert.equal(
    ClientMsg.safeParse({type: 'session.message', text: ' ', attachments: []})
      .success,
    false,
  );

  for (const id of ['../x', 'a/b', '', 'x.toolongextension']) {
    const msg = {
      type: 'session.message',
      text: 'hi',
      attachments: [{...file, id}],
    };

    assert.equal(ClientMsg.safeParse(msg).success, false, id);
  }
});

test('core events round-trip with their session stamp', () => {
  const event = CoreEvent.parse({
    sessionId: 's1',
    seq: 2,
    type: 'tool.finished',
    callId: 'call-1',
    ok: true,
    summary: 'Wrote hello.txt',
    output: 'Wrote hello.txt.',
  });

  assert.deepEqual(CoreEvent.parse(JSON.parse(JSON.stringify(event))), event);
  assert.equal(
    CoreEvent.safeParse({sessionId: 's1', seq: -1, type: 'session.cancel'})
      .success,
    false,
  );

  const started = CoreEvent.parse({
    sessionId: 's1',
    seq: 3,
    type: 'tool.started',
    callId: 'call-2',
    tool: 'run_command',
    at: 1_700_000_000_000,
    input: {command: 'echo hi'},
  });

  assert.deepEqual(
    CoreEvent.parse(JSON.parse(JSON.stringify(started))),
    started,
  );

  assert.equal(
    started.type === 'tool.started' ? started.at : undefined,
    1_700_000_000_000,
  );

  const legacyStarted = CoreEvent.parse({
    sessionId: 's1',
    seq: 4,
    type: 'tool.started',
    callId: 'call-3',
    tool: 'read_file',
  });

  assert.equal(
    legacyStarted.type === 'tool.started' ? legacyStarted.at : 'wrong',
    undefined,
  );
});

test('pending actions keep exec and write apart', () => {
  assert.equal(
    PendingAction.parse({kind: 'exec', command: 'pnpm test'}).kind,
    'exec',
  );

  const write = PendingAction.parse({
    kind: 'write',
    path: 'src/main.ts',
    preview: '+ const x = 1;',
  });

  assert.equal(write.kind, 'write');
  assert.equal(
    PendingAction.safeParse({kind: 'write', path: 'src/main.ts'}).success,
    false,
  );
});

test("app proposals carry a domain's own request, and approvals may carry the user's revision", () => {
  const action = {
    kind: 'app',
    proposal: {
      domain: 'mcp',
      request: {
        type: 'mcp.save',
        name: 'langsmith',
        config: {command: 'uvx'},
      },
      missingSecrets: ['LANGSMITH_API_KEY'],
    },
  };

  assert.deepEqual(PendingAction.parse(action), action);
  assert.equal(
    PendingAction.safeParse({
      kind: 'app',
      proposal: {domain: 'nope', request: {}},
    }).success,
    false,
  );

  const bad = {
    ...action,
    proposal: {...action.proposal, request: {type: 'mcp.save', name: 'x'}},
  };

  assert.equal(PendingAction.safeParse(bad).success, false);

  const answer = {
    type: 'approval.respond',
    requestId: 'r',
    decision: 'approve',
    revised: action,
  };

  assert.deepEqual(ClientMsg.parse(answer), answer);
  assert.equal(
    ClientMsg.safeParse({...answer, revised: {kind: 'app'}}).success,
    false,
  );

  assert.equal(APP_TOOLS.mcp, 'werk_mcp');
});

test('repository MCP trust proposals carry the checkout and exact file hashes', () => {
  const action = {
    kind: 'app',
    proposal: {
      domain: 'mcp',
      request: {
        type: 'mcp.trust',
        workspaceId: 'p1',
        worktreeId: 'w1',
        files: [{file: '/repo/.mcp.json', hash: 'a'.repeat(64)}],
      },
    },
  };

  assert.deepEqual(PendingAction.parse(action), action);
  assert.match(
    describeProposal(AppProposal.parse(action.proposal)),
    /Allow MCP servers from \/repo\/\.mcp\.json/,
  );

  assert.equal(
    PendingAction.safeParse({
      ...action,
      proposal: {
        ...action.proposal,
        request: {
          ...action.proposal.request,
          files: [{file: '/repo/.mcp.json', hash: 'stale'}],
        },
      },
    }).success,
    false,
  );
});

test('settings proposals never carry an API key; clients send keys straight to the host', () => {
  const credential = {name: 'OpenAI', providerId: 'openai'};
  const proposal = {
    domain: 'settings',
    request: {type: 'settings.addCredential', credential},
    subject: 'OpenAI',
  };

  assert.deepEqual(PendingAction.parse({kind: 'app', proposal}), {
    kind: 'app',
    proposal,
  });

  assert.equal(
    describeProposal(AppProposal.parse(proposal)),
    'Save an API key for OpenAI',
  );

  const withKey = {
    ...proposal,
    request: {...proposal.request, credential: {...credential, apiKey: 'sk-x'}},
  };

  assert.equal(
    PendingAction.safeParse({kind: 'app', proposal: withKey}).success,
    false,
  );

  const answer = {
    type: 'approval.respond',
    requestId: 'r',
    decision: 'approve',
  };

  assert.equal(
    ClientMsg.safeParse({...answer, revised: {kind: 'app', proposal: withKey}})
      .success,
    false,
  );

  const replaced = {
    type: 'settings.updateCredential',
    credentialId: 'c1',
    update: {apiKey: 'sk-x'},
  };

  assert.equal(
    PendingAction.safeParse({
      kind: 'app',
      proposal: {domain: 'settings', request: replaced},
    }).success,
    false,
  );

  const select = {
    domain: 'settings',
    request: {type: 'settings.selectModel', modelId: 'a/b', effort: 'max'},
    subject: 'Claude Opus 4.5',
  };

  assert.equal(
    describeProposal(AppProposal.parse(select)),
    'Switch to Claude Opus 4.5 (max effort)',
  );

  assert.equal(APP_TOOLS.settings, 'werk_settings');
});

test('secret references are found in every part of a server config', () => {
  assert.deepEqual(
    mcpSecretRefs({
      command: 'run',
      args: ['--token=${TOKEN}', '${TOKEN}'],
      env: {A: '${A_KEY}', B: 'plain'},
      headers: {Authorization: 'Bearer ${API_KEY}'},
    }),
    ['TOKEN', 'A_KEY', 'API_KEY'],
  );

  assert.deepEqual(mcpSecretRefs({url: 'https://x/${bad-name}'}), []);
});

test('catalog entries describe exactly the secrets their config needs, and proposals carry them without the config', () => {
  const entry = {
    id: 'github',
    server: 'github',
    name: 'GitHub',
    description: 'Repositories.',
    homepage: 'https://github.com/github/github-mcp-server',
    source: 'curated',
    auth: 'secret',
    secrets: [
      {
        name: 'GH_TOKEN',
        label: 'GitHub token',
        help: 'https://github.com/settings/tokens',
      },
    ],
    config: {
      url: 'https://api.githubcopilot.com/mcp/',
      headers: {Authorization: 'Bearer ${GH_TOKEN}'},
    },
  } as const;

  assert.deepEqual(McpCatalogEntry.parse(entry), entry);
  assert.throws(
    () => McpCatalogEntry.parse({...entry, secrets: []}),
    /exactly the secrets/,
  );

  assert.throws(() => McpCatalogEntry.parse({...entry, server: 'not a name'}));
  assert.throws(() =>
    McpCatalogEntry.parse({
      ...entry,
      secrets: [{...entry.secrets[0], help: 'nope'}],
    }),
  );

  assert.doesNotThrow(() =>
    McpCatalog.parse({entries: [entry], registry: 'searching'}),
  );

  const proposal = {
    domain: 'mcp',
    request: {
      type: 'mcp.save',
      name: 'github',
      config: entry.config,
    },
    missingSecrets: ['GH_TOKEN'],
    catalog: mcpCatalogInfo(McpCatalogEntry.parse(entry)),
  } as const;

  assert.deepEqual(AppProposal.parse(proposal), proposal);
  assert.equal('config' in proposal.catalog, false);
});

test('adapter ids are the five supported families', () => {
  assert.deepEqual(AdapterId.options, [
    'anthropic',
    'openai',
    'google',
    'google-vertex',
    'openai-compatible',
  ]);

  assert.equal(AdapterId.safeParse('google').success, true);
  assert.equal(AdapterId.safeParse('google-vertex').success, true);
  assert.equal(AdapterId.safeParse('bedrock').success, false);
});

test('tool call subjects prefer the argument that identifies the call', () => {
  assert.equal(
    toolCallSubject({command: 'pnpm test', cwd: 'apps'}),
    'pnpm test',
  );

  assert.equal(toolCallSubject({path: 'src/main.ts'}), 'src/main.ts');
  assert.equal(toolCallSubject({pattern: 'Session'}), 'Session');
  assert.equal(toolCallSubject({glob: '**/*.ts'}), '**/*.ts');
  assert.equal(toolCallSubject({path: 12}), undefined);
  assert.equal(toolCallSubject(null), undefined);
  assert.equal(toolCallSubject('pnpm test'), undefined);
});

test('displayText trims overly long labels with an ellipsis instead of rejecting them', () => {
  const label = displayText(10, {min: 1});
  assert.equal(label.parse('short'), 'short');
  assert.equal(label.parse('exactly 10'), 'exactly 10');
  assert.equal(label.parse('longer than ten chars'), 'longer th…');
  assert.equal(label.safeParse('').success, false);

  // Never splits a surrogate pair (emoji = 2 UTF-16 code units).
  const withEmoji = `abcd🚀efgh`;
  const clipped = clipDisplayText(withEmoji, 6);
  assert.equal(clipped, 'abcd…');
});

test('moveBot accepts flat and sibling indices, including explicit root moves', () => {
  const {args} = invokes.moveBot;

  for (const input of [
    ['bot', 0],
    ['bot', 1, null],
    ['bot', 2, 'manager'],
  ]) {
    assert.deepEqual(args.parse(input), input);
  }

  assert.equal(args.safeParse(['bot', -1]).success, false);
  assert.equal(args.safeParse(['bot', 1.5]).success, false);
  assert.equal(args.safeParse(['bot', 0, '']).success, false);
});

test('SettingsUpdate validates botTeamMaxDepth bounds', () => {
  assert.equal(DEFAULT_BOT_TEAM_MAX_DEPTH, 4);
  assert.equal(
    SettingsUpdate.parse({botTeamMaxDepth: MIN_BOT_TEAM_MAX_DEPTH})
      .botTeamMaxDepth,
    MIN_BOT_TEAM_MAX_DEPTH,
  );

  assert.equal(
    SettingsUpdate.parse({botTeamMaxDepth: MAX_BOT_TEAM_MAX_DEPTH})
      .botTeamMaxDepth,
    MAX_BOT_TEAM_MAX_DEPTH,
  );

  assert.throws(() =>
    SettingsUpdate.parse({botTeamMaxDepth: MIN_BOT_TEAM_MAX_DEPTH - 1}),
  );

  assert.throws(() =>
    SettingsUpdate.parse({botTeamMaxDepth: MAX_BOT_TEAM_MAX_DEPTH + 1}),
  );

  assert.throws(() => SettingsUpdate.parse({botTeamMaxDepth: 2.5}));
});

test('BotInput distinguishes omitted parentId from explicit null', () => {
  const base = {
    name: 'Helper',
    job: 'Helps out.',
    mcpServers: [],
    policy: 'ask' as const,
    routines: [],
  };

  assert.equal(BotInput.parse(base).parentId, undefined);
  assert.equal(BotInput.parse({...base, parentId: 'mgr-1'}).parentId, 'mgr-1');
  assert.equal(BotInput.parse({...base, parentId: null}).parentId, null);
  assert.equal(BotInput.safeParse({...base, parentId: ''}).success, false);
});

test('memoryApply defaults omitted confidence to observed on add without affecting update', () => {
  const schema = invokes.memoryApply.args;

  const added = schema.parse([
    {kind: 'user'},
    {kind: 'add', fields: {text: 'Use pnpm'}},
  ]);

  assert.equal(added[1].kind, 'add');

  if (added[1].kind === 'add') {
    assert.equal(added[1].fields.confidence, 'observed');
  }

  const inferred = schema.parse([
    {kind: 'user'},
    {
      kind: 'add',
      fields: {text: 'Prefers short replies', confidence: 'inferred'},
    },
  ]);

  if (inferred[1].kind === 'add') {
    assert.equal(inferred[1].fields.confidence, 'inferred');
  }

  assert.equal(
    schema.safeParse([
      {kind: 'user'},
      {kind: 'add', fields: {text: 'Bad', confidence: 'high'}},
    ]).success,
    false,
  );

  const updated = schema.parse([
    {kind: 'user'},
    {kind: 'update', entryId: 'm_1', fields: {text: 'Updated'}},
  ]);

  assert.equal(updated[1].kind, 'update');

  if (updated[1].kind === 'update') {
    assert.equal(updated[1].fields.confidence, undefined);
  }
});

test('a proposal names the project a new thread or worktree goes to, within the limits of its fields', () => {
  const name = 'P'.repeat(200);
  const thread = AppProposal.parse({
    domain: 'thread',
    threadId: 't1',
    title: 'Fix it',
    prompt: 'Fix.',
    workspaceId: 'p1',
    worktreeId: null,
    placement: 'local',
    places: [],
    newWorktree: {branch: 'fix/x', base: 'main'},
    groupName: name,
  });

  assert.equal(
    describeProposal(thread),
    `Start a new thread in a new worktree on fix/x in the project ${name}: Fix it`,
  );

  // The longest branch with the longest project name: `to` carries only the branch.
  const worktree = AppProposal.parse({
    domain: 'worktree',
    action: 'create',
    branch: 'b'.repeat(180),
    base: 'main',
    from: 'main',
    to: `a new worktree on ${'b'.repeat(180)}`,
    changes: [],
    carry: false,
    groupId: 'g1',
    groupName: name,
  });

  assert.match(describeProposal(worktree), /in the project P+$/);
});

test('AppProposal normalizes legacy pre-rename project proposals and places', () => {
  const legacyWs = AppProposal.parse({
    domain: 'project',
    action: 'move',
    projectId: 'ws-1',
    from: 'Alpha',
    to: 'Beta',
    folders: ['/tmp/beta'],
  });

  assert.equal(legacyWs.domain, 'workspace');
  assert.equal(legacyWs.workspaceId, 'ws-1');
  assert.match(
    describeProposal(legacyWs),
    /Move this thread to the Beta workspace/,
  );

  const legacyThread = AppProposal.parse({
    domain: 'thread',
    action: 'start',
    threadId: 't-1',
    title: 'Investigate',
    prompt: 'Check logs',
    projectId: 'ws-1',
    worktreeId: null,
    placement: 'local',
    places: [
      {
        projectId: 'ws-1',
        projectName: 'Alpha',
        worktreeId: null,
        placement: 'local',
        name: 'main',
      },
    ],
  });

  assert.equal(legacyThread.domain, 'thread');
  assert.equal(legacyThread.workspaceId, 'ws-1');
  assert.equal(legacyThread.places[0]?.workspaceId, 'ws-1');
  assert.equal(legacyThread.places[0]?.workspaceName, 'Alpha');

  const legacyMoveGroup = AppProposal.parse({
    domain: 'worktree',
    action: 'move_to_project',
    projectId: 'ws-1',
    worktreeId: 'wt-1',
    worktreeName: 'feat-x',
    branches: ['feat-x'],
    fromGroupId: 'default',
    groupId: 'grp-1',
    from: 'No project',
    to: 'v2 Rewrite',
  });

  assert.equal(legacyMoveGroup.domain, 'worktree');

  if (legacyMoveGroup.action === 'move_to_project') {
    assert.equal(legacyMoveGroup.workspaceId, 'ws-1');
  }
});
