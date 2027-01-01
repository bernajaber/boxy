import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync, mkdtempSync, realpathSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

import type {CoreEvent} from '@n8n-werk/protocol';
import {stripHandoff} from '@n8n-werk/protocol/host-api/bots';
import {
  describeSchedule,
  nextRunAt,
} from '@n8n-werk/protocol/host-api/schedule';
import {MAX_THREAD_ROUTINES} from '@n8n-werk/protocol/host-api/thread-routines';

import type {AppContext} from '../src/app-context.ts';
import {MemoryDocuments} from '../src/data/memory-storage.ts';
import {GitLocks} from '../src/git/git-locks.ts';
import {WorkspaceStore} from '../src/stores/workspace-store.ts';
import {ThreadRoutines} from '../src/threads/thread-routines.ts';
import {threadStarterHost} from '../src/threads/thread-starter.ts';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {cwd, encoding: 'utf8'}).trim();

/** The enabled models: the thread's own, and a stronger one with more effort levels and a bigger window. */
const MODELS = [
  {
    id: 'model-1',
    name: 'Sonnet',
    modelId: 'sonnet',
    reasoning: {via: 'effort', levels: ['low', 'medium', 'high']},
    effort: 'medium',
    contextWindow: 200_000,
  },
  {
    id: 'model-2',
    name: 'Opus',
    modelId: 'opus',
    reasoning: {via: 'effort', levels: ['low', 'medium', 'high', 'max']},
    effort: 'high',
    contextWindow: 1_000_000,
  },
  // The app's default, which a bot's hand-offs run on.
  {id: 'default', name: 'Default', modelId: 'default', contextWindow: 100_000},
];

/** A model by id; ids the test doesn't list (as older threads' models) stand in as a model with no reasoning. */
const modelOf = (id: string) =>
  MODELS.find(m => m.id === id) ?? {id, name: id, contextWindow: 100_000};

async function setup(
  opts: {
    failStart?: boolean;
    asBot?: boolean;
    /** The thread messaged is working, so the message waits in its queue. */
    busy?: boolean;
    appPolicy?: 'read-only' | 'ask' | 'auto' | 'yolo';
    appNetwork?: 'off' | 'git' | 'full';
    parentPolicy?: 'read-only' | 'ask' | 'auto' | 'yolo';
    parentNetwork?: 'off' | 'git' | 'full';
  } = {},
) {
  const dir = mkdtempSync(path.join(tmpdir(), 'loop-starter-'));
  const store = await WorkspaceStore.open(null, dir);
  // App's folder is a git checkout on main, with one commit.
  const repo = realpathSync(mkdtempSync(path.join(tmpdir(), 'a-')));
  git(repo, 'init', '-q', '-b', 'main');
  writeFileSync(path.join(repo, 'a.txt'), 'one\n');
  git(repo, 'add', '.');
  git(
    repo,
    '-c',
    'user.email=t@t',
    '-c',
    'user.name=t',
    'commit',
    '-qm',
    'init',
  );

  const app = store.createWorkspace({
    name: 'App',
    sources: [{kind: 'folder', path: repo}],
  });

  // App is a git checkout; Docs is a plain folder.
  store.setRepoIdentities(
    app.id,
    new Map([
      [
        app.sources[0]!.id,
        {remote: 'github.com/acme/app', defaultBranch: 'main'},
      ],
    ]),
  );

  const docs = store.createWorkspace({
    name: 'Docs',
    sources: [{kind: 'folder', path: mkdtempSync(path.join(tmpdir(), 'd-'))}],
  });

  // A bot lives in a place of its own, with its one conversation; another bot, Scout, in another.
  const place = (name: string) =>
    store.createWorkspace({
      name,
      sources: [{kind: 'folder', path: mkdtempSync(path.join(tmpdir(), 'b-'))}],
    });

  const miraPlace = place('Mira');
  const scoutPlace = place('Scout');
  const mira = {
    id: 'bot-mira',
    name: 'Mira',
    policy: 'read-only',
    mcpServers: ['slack'],
    workspaceId: miraPlace.id,
    threadId: store.createThread(
      miraPlace.id,
      'Mira',
      'model-1',
      undefined,
      'local',
      {
        ...(opts.parentPolicy && {policy: opts.parentPolicy}),
        ...(opts.parentNetwork && {network: opts.parentNetwork}),
      },
    ).id,
  };

  const scout = {
    id: 'bot-scout',
    name: 'Scout',
    workspaceId: scoutPlace.id,
    threadId: store.createThread(scoutPlace.id, 'Scout', 'model-1').id,
  };

  const bots = [mira, scout];
  const parent = opts.asBot
    ? store.thread(mira.threadId)!
    : store.createThread(
        app.id,
        'Plan the release',
        'model-1',
        undefined,
        'local',
        {
          ...(opts.parentPolicy && {policy: opts.parentPolicy}),
          ...(opts.parentNetwork && {network: opts.parentNetwork}),
        },
      );

  const threadRoutines = await ThreadRoutines.open({
    documents: new MemoryDocuments(),
    busy: () => false,
    send: () => {},
    changed: () => {},
  });

  const started: {threadId: string; text: string}[] = [];
  const queued: {
    threadId: string;
    text: string;
    intent?: unknown;
    /** The queue it went to: the bot queue pauses while the user works or types in the thread. */
    via?: 'bot' | 'regular';
  }[] = [];

  const events = new Map<string, CoreEvent[]>();
  /** Who each started thread's first message says it is from. */
  const intents = new Map<string, unknown>();
  /** The started threads whose first message was marked as written by the user in the composer. */
  const typed = new Set<string>();

  const ctx = {
    store,
    cloudHidden: () => false,
    env: {dataDir: path.join(dir, 'data')},
    gitLocks: new GitLocks(),
    settings: {
      featureFlag: (id: string) => id === 'projects',
      policy: opts.appPolicy ?? 'auto',
      network: opts.appNetwork ?? 'git',
      models: MODELS,
      model: (id: string) => MODELS.find(m => m.id === id),
      modelFor: (id?: string | null) => modelOf(id ?? 'default'),
      worktreeCopy: ['.env*'],
    },
    placements: () => ['local'],
    runtime: () => ({}),
    gitQueue: {holds: () => false},
    queue: {
      add: (threadId: string, m: {text: string; intent?: unknown}) => {
        queued.push({threadId, text: m.text, intent: m.intent, via: 'regular'});

        return opts.busy ? 'queued-1' : null;
      },
      addBotMessage: (
        threadId: string,
        m: {text: string; intent?: unknown},
      ) => {
        queued.push({threadId, text: m.text, intent: m.intent, via: 'bot'});

        return opts.busy ? 'bot-queued-1' : null;
      },
      botQueueState: () =>
        opts.busy ? {paused: true, reason: 'working'} : {paused: false},
      listBotMessages: () => [],
      allBotQueues: () => [],
      updateBotMessage: () => {},
      removeBotMessage: () => {},
      clear: () => {},
    },
    attention: {markUnread: () => false},
    bots: {
      all: () => bots,
      ofThread: (id: string) => bots.find(b => b.threadId === id),
      ofWorkspace: (id: string) => bots.find(b => b.workspaceId === id),
    },
    broadcastWorkspace: () => {},
    scripts: {
      runHooksForTrigger: async () => {},
    },
    threadRoutines,
    startTurn: (
      threadId: string,
      m: {text: string; intent?: unknown; typed?: true},
    ) => {
      if (opts.failStart) throw new Error('No key for that model.');
      started.push({threadId, text: m.text});
      intents.set(threadId, m.intent);
      if (m.typed) typed.add(threadId);
    },
    threads: {
      status: () => 'idle',
      peekEvents: async (id: string) => events.get(id) ?? [],
      cachedEvents: (id: string) => events.get(id) ?? [],
      discard: () => {},
    },
  } as unknown as AppContext;

  return {
    ctx,
    repo,
    store,
    app,
    docs,
    parent,
    started,
    queued,
    events,
    intents,
    typed,
    scout,
    threadRoutines,
    host: threadStarterHost(ctx, parent.id),
  };
}

test('a new thread runs where this one does by default, and can go to any project; checkouts go by their default branch', async () => {
  const {host, app, docs} = await setup();
  const plan = await host.plan({
    title: 'Write notes',
    prompt: 'Draft the notes.',
  });

  assert.equal(plan.workspaceId, app.id);
  assert.equal(plan.worktreeId, null);
  assert.equal(plan.placement, 'local');
  assert.deepEqual(
    plan.places.map(p => `${p.workspaceName}/${p.name}`),
    ['App/main', 'Docs/Project folder'],
  );

  const elsewhere = await host.plan({title: 't', prompt: 'p', project: 'docs'});
  assert.equal(elsewhere.workspaceId, docs.id);
  await assert.rejects(
    async () => host.plan({title: 't', prompt: 'p', project: 'Nope'}),
    /no workspace called Nope/,
  );
});

test('starting a thread makes it with the planned id, links it to its parent and sends the prompt', async () => {
  const {host, store, parent, started, intents, typed} = await setup();
  const plan = await host.plan({
    title: 'Write notes',
    prompt: 'Draft the notes.',
  });

  const text = await host.start({domain: 'thread', ...plan});

  const child = store.thread(plan.threadId);
  assert.ok(child);
  assert.equal(child.startedBy, parent.id);
  assert.equal(child.title, 'Write notes');
  assert.equal(child.modelId, 'model-1');
  assert.deepEqual(started, [
    {threadId: plan.threadId, text: 'Draft the notes.'},
  ]);

  // Tagged with the parent thread so the transcript shows the handoff card and links back to it.
  assert.deepEqual(intents.get(plan.threadId), {
    kind: 'thread',
    threadId: parent.id,
    title: parent.title,
    started: true,
  });

  // Nor as text the user typed: the agent wrote this prompt, so it may not save to project memory on its word.
  assert.equal(typed.has(plan.threadId), false);
  assert.match(text, /Started the thread "Write notes"/);
  assert.match(text, /doesn't report back; check on it/);
  await assert.rejects(
    async () => host.start({domain: 'thread', ...plan}),
    /already been started/,
  );
});

test('a started thread is reported as the work of an agent, or of the bot that started it', async () => {
  for (const asBot of [false, true]) {
    const {host, store} = await setup({asBot});
    const sources: string[] = [];
    store.onCreated = (_, source) => sources.push(source);
    const plan = await host.plan({title: 't', prompt: 'p', project: 'App'});
    await host.start({domain: 'thread', ...plan});
    assert.deepEqual(sources, [asBot ? 'bot' : 'agent']);
  }
});

test("a new thread runs on this thread's model, effort and context window unless asked for others", async () => {
  const {host, store, parent} = await setup();
  store.updateThread(parent.id, {effort: 'low', contextLimit: 150_000});

  const same = await host.plan({title: 'Same', prompt: 'p'});
  assert.equal(same.modelId, 'model-1');
  assert.equal(same.effort, 'low');
  assert.equal(same.contextLimit, 150_000);

  // Another model keeps the effort and window it can.
  const opus = await host.plan({title: 'Opus', prompt: 'p', model: 'opus'});
  assert.equal(opus.modelId, 'model-2');
  assert.equal(opus.modelName, 'Opus');
  assert.equal(opus.effort, 'low');
  assert.equal(opus.contextLimit, 150_000);

  const asked = await host.plan({
    title: 'Opus max',
    prompt: 'p',
    model: 'Opus',
    effort: 'MAX',
    contextLimit: 600_000,
  });

  assert.equal(asked.effort, 'max');
  assert.equal(asked.contextLimit, 600_000);

  await host.start({domain: 'thread', ...asked});
  const child = store.thread(asked.threadId)!;
  assert.equal(child.modelId, 'model-2');
  assert.equal(child.effort, 'max');
  assert.equal(child.contextLimit, 600_000);

  // Sonnet has no "max", and its window is smaller.
  await assert.rejects(
    async () => host.plan({title: 't', prompt: 'p', effort: 'max'}),
    /offers low, medium, high effort/,
  );

  await assert.rejects(
    async () => host.plan({title: 't', prompt: 'p', contextLimit: 600_000}),
    /can't exceed/,
  );

  await assert.rejects(
    async () => host.plan({title: 't', prompt: 'p', model: 'gemini'}),
    /No enabled model matches/,
  );
});

test('a place that is not offered is refused', async () => {
  const {host} = await setup();
  const plan = await host.plan({title: 't', prompt: 'p'});
  await assert.rejects(
    async () => host.start({domain: 'thread', ...plan, worktreeId: 'gone'}),
    /isn't there anymore/,
  );
});

test('with a branch, the thread starts in a new worktree cut from the default branch', async () => {
  const {host, store, app, parent, repo, started, intents} = await setup();
  git(repo, 'switch', '-q', '-c', 'spike');

  const plan = await host.plan({
    title: 'Login fix',
    prompt: 'Fix login.',
    branch: 'fix/login',
  });

  assert.deepEqual(plan.newWorktree, {branch: 'fix/login', base: 'main'});
  assert.equal(plan.worktreeId, null);
  // Nothing is made until the user approves.
  assert.equal(store.workspace(app.id)!.worktrees?.length ?? 0, 0);

  const text = await host.start({domain: 'thread', ...plan});
  const [made] = store.workspace(app.id)!.worktrees!;
  assert.ok(made);
  assert.equal(made.repos[0]!.branch, 'fix/login');
  assert.ok(existsSync(made.repos[0]!.path));
  const child = store.thread(plan.threadId)!;
  assert.equal(child.worktreeId, made.id);
  // Spawned in a new worktree/branch: detached from the spawning thread, yet its opening prompt still links back.
  assert.equal(child.startedBy, undefined);
  assert.deepEqual(started, [{threadId: plan.threadId, text: 'Fix login.'}]);
  assert.deepEqual(intents.get(plan.threadId), {
    kind: 'thread',
    threadId: parent.id,
    title: parent.title,
    started: true,
  });

  assert.match(text, /a new worktree on fix\/login, cut from main/);
  assert.match(text, /runs detached/);
  assert.equal(await host.check(), "This thread hasn't started any threads.");
});

test('with a branch, from picks the base; a taken or unknown branch is refused when planned', async () => {
  const {host, repo} = await setup();
  git(repo, 'branch', 'taken');

  const plan = await host.plan({
    title: 't',
    prompt: 'p',
    branch: 'fix/a',
    from: 'taken',
  });

  assert.equal(plan.newWorktree?.base, 'taken');
  await assert.rejects(
    async () => host.plan({title: 't', prompt: 'p', branch: 'taken'}),
    /a branch called taken already/,
  );

  await assert.rejects(
    async () =>
      host.plan({title: 't', prompt: 'p', branch: 'fix/b', from: 'nope'}),
    /no branch called nope/,
  );
});

test('with existing: true, the thread starts in a new worktree on an existing branch', async () => {
  const {host, store, app, repo, started} = await setup();
  git(repo, 'branch', 'stack/1-split');

  const plan = await host.plan({
    title: 'Split files',
    prompt: 'Review stack/1-split.',
    branch: 'stack/1-split',
    existing: true,
  });

  assert.deepEqual(plan.newWorktree, {
    branch: 'stack/1-split',
    base: null,
    existing: true,
  });

  assert.equal(plan.worktreeId, null);

  const text = await host.start({domain: 'thread', ...plan});
  const [made] = store.workspace(app.id)!.worktrees!;
  assert.ok(made);
  assert.equal(made.repos[0]!.branch, 'stack/1-split');
  assert.ok(existsSync(made.repos[0]!.path));
  const child = store.thread(plan.threadId)!;
  assert.equal(child.worktreeId, made.id);
  assert.equal(child.startedBy, undefined);
  assert.deepEqual(started, [
    {threadId: plan.threadId, text: 'Review stack/1-split.'},
  ]);

  assert.match(text, /a new worktree on stack\/1-split/);
  assert.doesNotMatch(text, /cut from/);
  assert.match(text, /runs detached/);

  await assert.rejects(
    async () =>
      host.plan({
        title: 't',
        prompt: 'p',
        branch: 'stack/missing',
        existing: true,
      }),
    /no branch called stack\/missing/,
  );
});

test('a new worktree goes again when its thread cannot start', async () => {
  const {host, store, app, repo} = await setup({failStart: true});
  let createdWtPath = '';
  let createdTip = '';
  const origAddWorktree = store.addWorktree.bind(store);

  store.addWorktree = ((workspaceId, wt) => {
    createdWtPath = wt.repos[0]?.path ?? '';
    createdTip = git(repo, 'rev-parse', 'refs/heads/fix/c');

    return origAddWorktree(workspaceId, wt);
  }) as typeof store.addWorktree;

  const plan = await host.plan({title: 't', prompt: 'p', branch: 'fix/c'});
  await assert.rejects(
    async () => host.start({domain: 'thread', ...plan}),
    /No key/,
  );

  assert.ok(createdWtPath, 'created worktree path must have been captured');
  assert.ok(
    createdTip.length >= 40,
    'created branch tip must have been captured',
  );

  assert.equal(
    existsSync(createdWtPath),
    false,
    'rolled-back checkout folder must be removed from disk',
  );

  assert.equal(store.workspace(app.id)!.worktrees?.length ?? 0, 0);
  assert.equal(store.thread(plan.threadId), undefined);
  assert.equal(
    git(repo, 'rev-parse', 'refs/heads/fix/c'),
    createdTip,
    'failed child-start rollback must preserve the local branch at its exact tip',
  );
});

test('rolling back a failed start on an existing branch keeps the branch intact', async () => {
  const {host, store, app, repo} = await setup({failStart: true});
  git(repo, 'branch', 'stack/keep-me');

  const plan = await host.plan({
    title: 't',
    prompt: 'p',
    branch: 'stack/keep-me',
    existing: true,
  });

  await assert.rejects(
    async () => host.start({domain: 'thread', ...plan}),
    /No key/,
  );

  assert.equal(store.workspace(app.id)!.worktrees?.length ?? 0, 0);
  assert.equal(store.thread(plan.threadId), undefined);
  assert.match(
    git(repo, 'branch', '--list', 'stack/keep-me'),
    /stack\/keep-me/,
  );
});

test('check reports only the threads this one started, with what they last wrote', async () => {
  const {host, store, app, events} = await setup();
  assert.equal(await host.check(), "This thread hasn't started any threads.");

  const plan = await host.plan({title: 'Write notes', prompt: 'Draft.'});
  await host.start({domain: 'thread', ...plan});
  events.set(plan.threadId, [
    {type: 'turn.started'},
    {type: 'assistant.delta', text: 'Notes are in NOTES.md.'},
    {type: 'turn.finished', status: 'completed'},
  ] as unknown as CoreEvent[]);

  assert.equal(
    await host.check(),
    `- Write notes (id ${plan.threadId}): finished. Last wrote: Notes are in NOTES.md.`,
  );

  assert.match(
    await host.check(plan.threadId),
    /What it last wrote:\nNotes are in NOTES\.md\./,
  );

  const other = store.createThread(app.id, 'Unrelated');
  await assert.rejects(
    async () => host.check(other.id),
    /didn't start a thread/,
  );
});

test('a regular thread can list and message other user threads (without reporting back), and cannot message bots or private bot threads', async () => {
  const {host, store, app, parent, queued, scout} = await setup();
  const notes = store.createThread(app.id, 'Release notes', 'model-1');
  const secret = store.createThread(
    app.id,
    'Scout scratch',
    'model-1',
    undefined,
    'local',
    {privateTo: 'bot-scout'},
  );

  const listed = host.list!();
  assert.match(listed, new RegExp(`Release notes \\(id ${notes.id}\\)`));
  // Never lists itself, bots, or a bot's private threads.
  assert.doesNotMatch(listed, new RegExp(parent.id));
  assert.doesNotMatch(listed, /Scout|Mira/);
  assert.doesNotMatch(listed, new RegExp(secret.id));

  const planned = await host.planMessage!(notes.id, 'Add the June fixes.');
  assert.equal(planned.threadId, notes.id);
  assert.equal(planned.title, 'Release notes');
  assert.equal(planned.prompt, 'Add the June fixes.');

  const text = await host.message!(notes.id, 'Add the June fixes.');
  assert.match(text, /doesn't report back/);
  // It says which thread sent it: to the agent in its text, and to the app in its intent, for a way back.
  assert.deepEqual(queued, [
    {
      threadId: notes.id,
      text: `[From the thread "${parent.title}" (id ${parent.id})] Add the June fixes.`,
      intent: {kind: 'thread', threadId: parent.id, title: parent.title},
      // Outside a project it goes in the thread's normal queue, as before.
      via: 'regular',
    },
  ]);

  assert.equal(stripHandoff(queued[0]!.text), 'Add the June fixes.');

  await assert.rejects(
    async () => host.planMessage!(scout.threadId, 'hi'),
    /bot's conversation/,
  );

  await assert.rejects(
    async () => host.planMessage!(secret.id, 'hi'),
    /no thread/,
  );

  await assert.rejects(
    async () => host.planMessage!(parent.id, 'hi'),
    /this conversation/,
  );
});

test("a message to a busy thread tells the sender it waits in that thread's queue", async () => {
  const {host, store, app} = await setup({busy: true});
  const notes = store.createThread(app.id, 'Release notes', 'model-1');

  const text = await host.message!(notes.id, 'Add the June fixes.');
  assert.match(text, /^Queued it for "Release notes"/);
  assert.match(text, /once its current turn ends/);
});

test("no thread starts in a bot's place: a bot names one of the user's projects", async () => {
  const {host, app} = await setup({asBot: true});
  await assert.rejects(
    async () => host.plan({title: 't', prompt: 'p'}),
    /Name the project to start it in\. Projects: App, Docs\./,
  );

  await assert.rejects(
    async () => host.plan({title: 't', prompt: 'p', project: 'Scout'}),
    /no workspace called Scout/,
  );

  const plan = await host.plan({title: 't', prompt: 'p', project: 'app'});
  assert.equal(plan.workspaceId, app.id);
  assert.deepEqual(
    plan.places.map(p => p.workspaceName),
    ['App', 'Docs'],
  );
});

test("a bot lists the user's threads and sends one work, whose answer comes back to it; never a bot's conversation", async () => {
  const {host, store, app, queued, scout} = await setup({asBot: true});
  const notes = store.createThread(app.id, 'Release notes', 'model-1');

  const listed = host.list!();
  assert.match(
    listed,
    new RegExp(`Release notes \\(id ${notes.id}\\), in App: idle`),
  );

  assert.doesNotMatch(listed, /Scout|Mira/);
  assert.match(host.list!('docs'), /no threads in Docs/);

  const text = await host.message!(notes.id, 'Add the June fixes.');
  assert.match(text, /answer arrives as a new message/);
  assert.deepEqual(queued, [
    {
      threadId: notes.id,
      text: 'Add the June fixes.',
      intent: {kind: 'task', fromId: 'bot-mira', fromName: 'Mira'},
      via: 'bot',
    },
  ]);

  await assert.rejects(
    async () => host.message!(scout.threadId, 'hi'),
    /message_bot/,
  );

  await assert.rejects(async () => host.message!('nope', 'hi'), /no thread/);
});

test("a bot's own thread is kept to it; one the user asked for is theirs", async () => {
  const {host, store, app} = await setup({asBot: true});
  const own = await host.plan({title: 'Scratch', prompt: 'p', project: 'app'});
  await host.start({domain: 'thread', ...own, private: true});
  assert.equal(store.thread(own.threadId)!.privateTo, 'bot-mira');

  const asked = await host.plan({title: 'Asked', prompt: 'p', project: 'app'});
  await host.start({domain: 'thread', ...asked});
  assert.equal(store.thread(asked.threadId)!.privateTo, undefined);

  // It lists its own; another bot's own threads aren't its business.
  const scouts = store.createThread(
    app.id,
    'Scout scratch',
    'model-1',
    undefined,
    'local',
    {
      privateTo: 'bot-scout',
    },
  );

  const listed = host.list!();
  assert.match(listed, /Scratch/);
  assert.match(listed, /Asked/);
  assert.doesNotMatch(listed, new RegExp(scouts.id));
});

test('only a bot keeps a thread to itself', async () => {
  const {host, store} = await setup();
  const plan = await host.plan({title: 't', prompt: 'p'});
  await host.start({domain: 'thread', ...plan, private: true});
  assert.equal(store.thread(plan.threadId)!.privateTo, undefined);
});

test("a bot's thread that appears in a project inherits the project's permissions, not the bot's", async () => {
  const {host, store} = await setup({
    asBot: true,
    appPolicy: 'yolo',
    appNetwork: 'full',
    parentPolicy: 'ask', // The bot configuration wins over a stale conversation.
    parentNetwork: 'off',
  });

  // Visible in the project (for_user: true -> not private): gets the project's/app's permissions.
  const visible = await host.plan({
    title: 'Visible',
    prompt: 'p',
    project: 'app',
  });

  await host.start({domain: 'thread', ...visible});
  assert.equal(store.thread(visible.threadId)!.policy, 'yolo');
  assert.equal(store.thread(visible.threadId)!.network, 'full');
  assert.equal(store.thread(visible.threadId)?.mcpServers, undefined);

  // Private bot working thread: keeps the bot's own permissions.
  const scratch = await host.plan({
    title: 'Scratch',
    prompt: 'p',
    project: 'app',
  });

  await host.start({domain: 'thread', ...scratch, private: true});
  assert.equal(store.thread(scratch.threadId)!.policy, 'read-only');
  assert.equal(store.thread(scratch.threadId)!.network, 'off');
  assert.deepEqual(store.thread(scratch.threadId)?.mcpServers, ['slack']);
});

test('spawning a thread in another existing worktree or project leaves it detached, while a bot stays linked', async () => {
  const {host, store, app, docs, repo} = await setup();
  // Add an existing worktree to app.
  store.addWorktree(app.id, {
    id: 'wt-other',
    createdAt: Date.now(),
    repos: [
      {repoRoot: repo, path: repo, branch: 'feat/other', baseBranch: 'main'},
    ],
  });

  const plan = await host.plan({title: 'Other WT', prompt: 'p'});
  const wtText = await host.start({
    domain: 'thread',
    ...plan,
    worktreeId: 'wt-other',
  });

  assert.equal(store.thread(plan.threadId)!.worktreeId, 'wt-other');
  assert.equal(store.thread(plan.threadId)!.startedBy, undefined);
  assert.match(wtText, /runs detached/);

  const otherProjPlan = await host.plan({
    title: 'Docs task',
    prompt: 'p',
    project: docs.name,
  });

  await host.start({domain: 'thread', ...otherProjPlan});
  assert.equal(store.thread(otherProjPlan.threadId)!.workspaceId, docs.id);
  assert.equal(store.thread(otherProjPlan.threadId)!.startedBy, undefined);

  // A bot lives in its own place, so threads it hands off into a project/worktree stay linked to it.
  const botSetup = await setup({asBot: true});
  const botPlan = await botSetup.host.plan({
    title: 'Bot fix',
    prompt: 'p',
    project: 'app',
    branch: 'fix/bot',
  });

  await botSetup.host.start({domain: 'thread', ...botPlan});
  assert.equal(
    botSetup.store.thread(botPlan.threadId)!.startedBy,
    botSetup.parent.id,
  );
});

test('a non-bot thread still passes its own permissions to threads it starts', async () => {
  const {host, store} = await setup({
    appPolicy: 'yolo',
    appNetwork: 'full',
    parentPolicy: 'ask',
    parentNetwork: 'off',
  });

  const plan = await host.plan({title: 'Child', prompt: 'p'});
  await host.start({domain: 'thread', ...plan});
  assert.equal(store.thread(plan.threadId)!.policy, 'ask');
  assert.equal(store.thread(plan.threadId)!.network, 'off');
});

test("a thread started during a bot's work remembers it, even detached in another project", async () => {
  const {host, store, parent, events, docs} = await setup();

  const start = async (title: string) => {
    const plan = await host.plan({title, prompt: 'p', project: docs.name});
    await host.start({domain: 'thread', ...plan});

    return store.thread(plan.threadId)!;
  };

  assert.equal((await start('Mine')).fromBot, undefined);

  events.set(parent.id, [
    {
      type: 'turn.started',
      intent: {kind: 'task', fromId: 'bot-mira', fromName: 'Mira'},
    } as CoreEvent,
  ]);

  const child = await start('For Mira');
  assert.equal(child.startedBy, undefined);
  assert.equal(child.fromBot, true);

  // And so do the ones a thread like that starts.
  events.clear();
  store.updateThread(parent.id, {privateTo: 'bot-mira'});
  assert.equal((await start('Nested')).fromBot, true);
});

test('planUpdate and update rename and archive/unarchive a thread', async () => {
  const {host, store, app} = await setup();
  const peer = store.createThread(app.id, 'Old title', 'model-1');

  // Rename + archive peer
  const plan = await host.planUpdate!({
    threadId: peer.id,
    title: 'New title',
    archived: true,
  });

  assert.equal(plan.title, 'New title');
  assert.equal(plan.archived, true);
  assert.equal(plan.changes?.length, 2);

  const out = await host.update!({
    domain: 'thread',
    action: 'update',
    ...plan,
  });

  assert.match(out, /Updated thread "New title"/);
  assert.equal(store.thread(peer.id)?.title, 'New title');
  assert.ok(store.thread(peer.id)?.archivedAt);

  // No-op is refused
  assert.throws(
    () =>
      host.planUpdate!({threadId: peer.id, title: 'New title', archived: true}),
    /Nothing would change/,
  );

  // Unarchive peer
  const restore = await host.planUpdate!({threadId: peer.id, archived: false});
  await host.update!({domain: 'thread', action: 'update', ...restore});
  assert.equal(store.thread(peer.id)?.archivedAt, undefined);
});

test('update archiving a thread also archives its subthreads', async () => {
  const {host, store, app} = await setup();
  const root = store.createThread(app.id, 'Root', 'model-1');
  const child = store.createThread(
    app.id,
    'Child',
    'model-1',
    undefined,
    'local',
    {
      startedBy: root.id,
    },
  );

  const grandchild = store.createThread(
    app.id,
    'Grandchild',
    'model-1',
    undefined,
    'local',
    {startedBy: child.id},
  );

  const unrelated = store.createThread(app.id, 'Unrelated', 'model-1');

  const plan = await host.planUpdate!({threadId: root.id, archived: true});
  await host.update!({domain: 'thread', action: 'update', ...plan});

  assert.ok(store.thread(root.id)?.archivedAt);
  assert.ok(store.thread(child.id)?.archivedAt);
  assert.ok(store.thread(grandchild.id)?.archivedAt);
  assert.equal(store.thread(unrelated.id)?.archivedAt, undefined);
});

test('a reminder in minutes on another thread is fixed to a time on the card, and that is what is approved', async () => {
  const {host, store, app} = await setup();
  const notes = store.createThread(app.id, 'Release notes', 'model-1');
  const before = Date.now();
  const plan = host.planSchedule!({
    threadId: notes.id,
    prompt: 'Look again',
    schedule: {kind: 'once', inMinutes: 2},
  });

  assert.ok(plan);
  assert.equal(plan.schedule?.kind, 'once');
  // The card's line and the proposal's schedule are the same minute, two from now (rounded up).
  assert.equal(plan.changes?.[0]?.after, describeSchedule(plan.schedule!));
  const at = nextRunAt(plan.schedule!, before - 60_000)!;
  assert.ok(at >= before + 2 * 60_000 && at <= before + 3 * 60_000);
  // This thread's own needs no card.
  assert.equal(
    host.planSchedule!({prompt: 'x', schedule: {kind: 'once', inMinutes: 2}}),
    null,
  );
});

test('a full thread is refused when a schedule on it is planned, before any card; changing or removing one still asks', async () => {
  const {host, store, app, threadRoutines} = await setup();
  const full = store.createThread(app.id, 'Latency spike', 'model-1');
  for (let i = 0; i < MAX_THREAD_ROUTINES; i++)
    threadRoutines.save(full.id, {
      prompt: `n${i}`,
      schedule: {kind: 'hourly', minute: i},
    });

  assert.throws(
    () =>
      host.planSchedule!({
        threadId: full.id,
        prompt: 'One more',
        schedule: {kind: 'daily', time: '10:00'},
      }),
    /at most 20 schedules/,
  );

  const [first] = threadRoutines.list(full.id);
  const change = host.planSchedule!({
    threadId: full.id,
    id: first!.id,
    prompt: 'Changed',
  });

  assert.equal(change?.changes?.[0]?.label, 'Change schedule');
  const remove = host.planSchedule!({
    threadId: full.id,
    id: first!.id,
    remove: true,
  });

  assert.equal(remove?.changes?.[0]?.label, 'Remove schedule');
});

const RELEASE = {
  id: 'release',
  name: 'Release',
  description: '',
  notes: '',
  worktreeIds: [],
  issueIds: [],
  linearProjectIds: [],
};

/** The project a thread is in: its worktree's, else its own mark. */
function projectOf(store: WorkspaceStore, threadId: string) {
  const t = store.thread(threadId)!;
  if (!t.worktreeId) return t.workspaceGroupId;

  return store
    .workspace(t.workspaceId)!
    .groups?.find(g => g.worktreeIds.includes(t.worktreeId!))?.id;
}

test('a thread in a named project starts its children there, unless in_project says otherwise', async () => {
  const {host, ctx, store, app, docs, parent} = await setup();
  store.saveWorkspaceGroup(app.id, RELEASE);
  store.saveWorkspaceGroup(app.id, {...RELEASE, id: 'spike', name: 'Spike'});
  store.saveWorkspaceGroup(docs.id, {...RELEASE, id: 'guides', name: 'Guides'});
  store.moveThreadToGroup(app.id, 'release', parent.id);
  const input = {title: 'Child', prompt: 'Go.'};

  const start = async (extra: Partial<Parameters<typeof host.plan>[0]>) => {
    const plan = await host.plan({...input, ...extra});
    const text = await host.start({domain: 'thread', ...plan});

    return {plan, text, id: plan.threadId};
  };

  // Inherited: a new worktree joins the project; without one the thread is marked with it.
  const branched = await start({branch: 'feat/a'});
  // The card names it, also when it is only inherited.
  assert.equal(branched.plan.groupId, 'release');
  assert.equal(branched.plan.groupName, 'Release');
  assert.equal(projectOf(store, branched.id), 'release');
  assert.match(branched.text, /in the project Release/);
  const plain = await start({});
  assert.equal(projectOf(store, plain.id), 'release');

  // Asked for: by name or id, and 'default' for No project.
  const named = await start({branch: 'feat/b', inProject: 'spike'});
  assert.equal(named.plan.groupId, 'spike');
  assert.equal(named.plan.groupName, 'Spike');
  assert.equal(projectOf(store, named.id), 'spike');
  assert.match(named.text, /in the project Spike/);
  assert.equal(
    projectOf(store, (await start({inProject: 'Spike'})).id),
    'spike',
  );

  const none = await start({branch: 'feat/c', inProject: 'default'});
  assert.equal(projectOf(store, none.id), undefined);
  assert.equal(none.plan.groupName, undefined);
  assert.doesNotMatch(none.text, /in the project/);
  assert.equal(
    projectOf(store, (await start({inProject: 'default'})).id),
    undefined,
  );

  await assert.rejects(
    async () => host.plan({...input, inProject: 'Nope'}),
    /No project matches "Nope"/,
  );

  // Another workspace: nothing is inherited, and in_project names one of its projects.
  assert.equal(
    projectOf(store, (await start({project: 'Docs'})).id),
    undefined,
  );

  await assert.rejects(
    async () => host.plan({...input, project: 'Docs', inProject: 'Release'}),
    /No project matches/,
  );

  assert.equal(
    projectOf(store, (await start({project: 'Docs', inProject: 'Guides'})).id),
    'guides',
  );

  // A child in this thread's worktree keeps that worktree's project; from there a new worktree still inherits.
  const inTree = threadStarterHost(ctx, branched.id);
  await assert.rejects(
    async () => inTree.plan({...input, inProject: 'Spike'}),
    /which is in Release/,
  );

  assert.equal((await inTree.plan(input)).groupName, 'Release');
  const sibling = await inTree.plan({...input, branch: 'feat/d'});
  await inTree.start({domain: 'thread', ...sibling});
  assert.equal(projectOf(store, sibling.threadId), 'release');

  // A project deleted after the plan leaves the child in No project, and says so.
  const late = await host.plan({
    ...input,
    branch: 'feat/e',
    inProject: 'Spike',
  });

  store.deleteWorkspaceGroup(app.id, 'spike');
  const text = await host.start({domain: 'thread', ...late});
  assert.equal(projectOf(store, late.threadId), undefined);
  assert.match(text, /is gone, so it is in No project/);

  // A proposal that lost its project on the card (another place was picked) starts in none: nothing is inherited
  // behind the card's back.
  const {groupId: _, groupName: __, ...bare} = await host.plan(input);
  await host.start({domain: 'thread', ...bare});
  assert.equal(projectOf(store, bare.threadId), undefined);
});

test("a bot's thread in a user workspace joins no project unless asked", async () => {
  const {host, store, app} = await setup({asBot: true});
  store.saveWorkspaceGroup(app.id, RELEASE);
  const input = {title: 'Task', prompt: 'Go.', project: 'App'};
  const plan = await host.plan(input);
  await host.start({domain: 'thread', ...plan});
  assert.equal(projectOf(store, plan.threadId), undefined);
  const asked = await host.plan({...input, inProject: 'Release'});
  await host.start({domain: 'thread', ...asked});
  assert.equal(projectOf(store, asked.threadId), 'release');
});

test('a thread started in a new worktree from a board card keeps startedBy linked to the origin card', async () => {
  const {host, store, parent} = await setup();
  store.setThreadBoard(parent.id, {
    stageId: 'build',
    status: 'working',
    updatedAt: Date.now(),
  });

  const plan = await host.plan({
    title: 'Audit refresh token tests',
    prompt: 'Audit refresh token tests in a separate branch.',
    branch: 'feat/audit-refresh-tests',
  });

  await host.start({domain: 'thread', ...plan});
  const child = store.thread(plan.threadId)!;
  assert.equal(child.startedBy, parent.id);
});

test('parallel start calls creating new worktrees serialize with wait=true and await worktree:create hooks before startTurn', async () => {
  const {host, store, app, started, ctx} = await setup();
  const order: string[] = [];

  (
    ctx as unknown as {
      scripts: {
        runHooksForTrigger: (
          place: {worktreeId: string | null},
          trigger: string,
        ) => Promise<void>;
      };
    }
  ).scripts = {
    runHooksForTrigger: async (place, trigger) => {
      await new Promise(r => setTimeout(r, 30));
      order.push(`hook:${trigger}:${place.worktreeId}`);
    },
  };

  const origStartTurn = ctx.startTurn;

  ctx.startTurn = (threadId, m) => {
    const wtId = store.thread(threadId)?.worktreeId;
    order.push(`turn:${wtId}`);

    return origStartTurn(threadId, m);
  };

  const plan1 = await host.plan({
    title: 'Parallel one',
    prompt: 'First parallel task.',
    branch: 'feat/parallel-one',
  });

  const plan2 = await host.plan({
    title: 'Parallel two',
    prompt: 'Second parallel task.',
    branch: 'feat/parallel-two',
  });

  const results = await Promise.all([
    host.start({domain: 'thread', ...plan1}),
    host.start({domain: 'thread', ...plan2}),
  ]);

  assert.equal(results.length, 2);
  assert.equal(started.length, 2);
  const wts = (store.workspace(app.id)!.worktrees ?? []).filter(w =>
    ['feat/parallel-one', 'feat/parallel-two'].includes(
      w.repos[0]?.branch ?? '',
    ),
  );

  assert.equal(
    wts.length,
    2,
    'both concurrent worktree creations must succeed without lock contention failure',
  );

  for (const w of wts) {
    const hookIdx = order.indexOf(`hook:worktree:create:${w.id}`);
    const turnIdx = order.indexOf(`turn:${w.id}`);
    assert.ok(hookIdx >= 0, 'worktree:create hook must run');
    assert.ok(
      turnIdx > hookIdx,
      'worktree:create hook must finish before startTurn',
    );
  }
});
