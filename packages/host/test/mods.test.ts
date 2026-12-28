import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, test} from 'node:test';
import {runInNewContext} from 'node:vm';

import {parseSkill} from '@n8n-werk/core';
import {Session} from '@n8n-werk/core';
import type {CoreEvent} from '@n8n-werk/protocol';
import {LocalSandbox} from '@n8n-werk/sandbox';

import {createAutoGate} from '../src/auto-gate.ts';
import {botGate} from '../src/bots/bot-gate.ts';
import {botContext} from '../src/bots/bot-guidance.ts';
import type {StoredBot} from '../src/bots/bots.ts';
import {sessionTools} from '../src/composition/tools.ts';
import {fileStorage} from '../src/data/file-storage.ts';
import {modHandlers} from '../src/handlers/mod-handlers.ts';
import {createHost} from '../src/index.ts';
import {KeyCipher} from '../src/key-cipher.ts';
import {MOD_LINK_SCRIPT} from '../src/mods/mod-link-script.ts';
import {
  ModManager,
  type ModManagerDeps,
  type WorkspaceModRoot,
} from '../src/mods/mod-manager.ts';
import {ModStore} from '../src/mods/mod-store.ts';
import {modAppTool} from '../src/mods/mod-tool.ts';
import type {ModBotInfo, ModDeliverMessage} from '../src/mods/types.ts';
import {testEnv} from './host-env.ts';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'loop-mods-test-'));
  tempDirs.push(dir);

  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, {recursive: true, force: true});
  }
});

async function createHarness(
  workspaceRoots: WorkspaceModRoot[] = [],
  extra: Partial<ModManagerDeps> = {},
) {
  const dataDir = makeTempDir();
  const storage = fileStorage(dataDir);
  const cipher = new KeyCipher(randomBytes(32));
  const store = await ModStore.open(storage.documents, cipher);

  const delivered: Array<{threadId: string; message: ModDeliverMessage}> = [];
  const drafted: unknown[] = [];
  const approvals: Array<{
    threadId: string;
    requestId: string;
    decision: string;
  }> = [];

  let changes = 0;

  const bot: ModBotInfo = {
    id: 'bot-1',
    name: 'Ops Bot',
    job: 'Watch deploys and report failures.',
    threadId: 'thread-bot-1',
    workspaceId: 'proj-bot-1',
  };

  const manager = new ModManager(store, {
    userDir: join(dataDir, 'mods'),
    workspaceRoots: () => workspaceRoots,
    changed: () => {
      changes++;
    },
    allBots: () => [bot],
    getBot: id => (id === bot.id ? bot : undefined),
    botOfThread: threadId => (threadId === bot.threadId ? bot : undefined),
    deliver: (threadId, message) => {
      delivered.push({threadId, message});

      return `q-${delivered.length}`;
    },
    draftThread: (input, modName) => void drafted.push({...input, modName}),
    events: () => [],
    running: () => false,
    threadOwner: threadId => (threadId === bot.threadId ? {bot} : undefined),
    respondApproval: async (threadId, msg) => {
      approvals.push({
        threadId,
        requestId: msg.requestId,
        decision: msg.decision,
      });
    },
    saveAttachment: async () => ({
      id: 'att-1',
      name: 'photo.png',
      mediaType: 'image/png',
      size: 4,
    }),
    workspaceDirs: () => [],
    ...extra,
  });

  return {
    drafted,
    dataDir,
    userDir: join(dataDir, 'mods'),
    storage,
    store,
    manager,
    bot,
    delivered,
    approvals,
    getChanges: () => changes,
  };
}

test('runs a Telegram-style .ts channel mod end-to-end with encrypted secrets, RPC, bot guidance, events, and delivery', async () => {
  const h = await createHarness();
  const modDir = join(h.userDir, 'telegram-bridge');
  mkdirSync(modDir, {recursive: true});

  writeFileSync(
    join(modDir, 'mod.json'),
    JSON.stringify(
      {
        id: 'telegram-bridge',
        name: 'Telegram Bridge',
        description:
          'Connects Loop bots to Telegram with replies and approvals.',
        group: 'Notifications',
        host: 'host.ts',
        permissions: [
          'threads.events',
          'threads.deliver',
          'threads.approvals',
          'bots.read',
          'bots.events',
          'bots.prompt',
          'network',
        ],
        secrets: [
          {
            key: 'TELEGRAM_BOT_TOKEN',
            label: 'Bot token',
            required: true,
          },
        ],
      },
      null,
      2,
    ),
  );

  // Uses TypeScript syntax to verify native Node type-stripping on load.
  writeFileSync(
    join(modDir, 'host.ts'),
    `
interface InboundPayload {
  botId: string;
  text: string;
  chatId: number;
}

export default {
  onStart(ctx: any) {
    const finishedThreads: string[] = [];
    const botEvents: string[] = [];

    ctx.storage.set('started', true);

    ctx.extendBotPrompt((bot: {id: string; name: string}) => ({
      text: "Telegram is connected for " + bot.name + ". Keep replies concise for mobile.",
      externalChannel: true,
    }));

    ctx.onBotEvent((ev: {type: string}) => {
      botEvents.push(ev.type);
    });

    ctx.onTurnFinished((threadId: string) => {
      finishedThreads.push(threadId);
    });

    ctx.rpc.handle('status', () => ({
      hasToken: ctx.secrets.has('TELEGRAM_BOT_TOKEN'),
      tokenPrefix: ctx.secrets.get('TELEGRAM_BOT_TOKEN')?.slice(0, 4) ?? null,
      finishedThreads,
      botEvents,
      started: ctx.storage.get('started'),
    }));

    ctx.rpc.handle('receiveMessage', (payload: InboundPayload) => {
      const target = ctx.bots.get(payload.botId);
      if (!target) throw new Error('Bot not found');

      return ctx.bots.deliver(target.threadId, {
        text: payload.text,
        external: {modId: ctx.modId, meta: {chatId: payload.chatId}},
      });
    });

    ctx.rpc.handle('approve', async (payload: {threadId: string; requestId: string}) => {
      await ctx.threads.respondApproval(payload.threadId, {
        type: 'approval.respond',
        requestId: payload.requestId,
        decision: 'approve',
      });

      return {ok: true};
    });
  },
};
`,
  );

  await h.manager.start();

  // 1. Mod is discovered, active, and exposes its files + RPC methods without leaking secrets.
  let view = h.manager.view();
  assert.equal(view.mods.length, 1);
  const tg = view.mods[0]!;
  assert.equal(tg.id, 'telegram-bridge');
  assert.equal(tg.status, 'active');
  assert.equal(tg.groupId, 'notifications');
  assert.equal(tg.secrets[0]!.isSet, false);
  assert.deepEqual(tg.rpcMethods, ['approve', 'receiveMessage', 'status']);
  assert.ok(tg.files.some(f => f.name === 'mod.json'));
  assert.ok(tg.files.some(f => f.name === 'host.ts'));

  // 2. Saving an encrypted secret restarts the mod and makes it available via ctx.secrets.get()
  //    while never appearing in raw mod-secrets.json or ModsView.
  view = await h.manager.setSecrets('telegram-bridge', {
    TELEGRAM_BOT_TOKEN: '123456:super-secret-token',
  });

  await h.store.flush();
  assert.equal(view.mods[0]!.secrets[0]!.isSet, true);
  assert.ok(!JSON.stringify(view).includes('super-secret-token'));

  const rawSecrets = await h.storage.documents.read('mod-secrets.json');
  assert.ok(rawSecrets && !rawSecrets.includes('super-secret-token'));

  // 3. Bot prompt injection removes the "only in this app" limitation and adds channel guidance.
  const additions = h.manager.botPromptAdditions(h.bot);
  assert.equal(additions.hasExternalChannel, true);
  assert.match(additions.sections[0]!, /Telegram is connected for Ops Bot/);

  const storedBot: StoredBot = {
    id: h.bot.id,
    name: h.bot.name,
    job: h.bot.job,
    threadId: h.bot.threadId,
    workspaceId: h.bot.workspaceId,
    face: 'iris',
    policy: 'ask',
    mcpServers: [],
    routines: [],
    triggers: [],
    createdAt: 0,
    updatedAt: 0,
  };

  const promptWithTg = botContext(
    storedBot,
    undefined,
    undefined,
    false,
    [storedBot],
    additions,
  );

  assert.match(promptWithTg, /Telegram is connected for Ops Bot/);
  assert.doesNotMatch(promptWithTg, /Your replies show only in this app/);

  // 4. Inbound message delivery stamps ExternalOrigin and hits ctx.bots.deliver.
  const queuedId = await h.manager.callRpc(
    'telegram-bridge',
    'receiveMessage',
    {
      botId: 'bot-1',
      text: 'Check staging health',
      chatId: 999,
    },
  );

  assert.equal(queuedId, 'q-1');
  assert.equal(h.delivered.length, 1);
  assert.deepEqual(h.delivered[0]!.message.external, {
    modId: 'telegram-bridge',
    meta: {chatId: 999},
  });

  // 5. Approval forwarding works.
  await h.manager.callRpc('telegram-bridge', 'approve', {
    threadId: 'thread-bot-1',
    requestId: 'req-42',
  });

  assert.deepEqual(h.approvals, [
    {threadId: 'thread-bot-1', requestId: 'req-42', decision: 'approve'},
  ]);

  // 6. Lifecycle & turn events flow to the mod.
  h.manager.onBotEvent({type: 'created', bot: h.bot});
  h.manager.onTurnFinished('thread-bot-1');

  const status = (await h.manager.callRpc(
    'telegram-bridge',
    'status',
    undefined,
  )) as {
    hasToken: boolean;
    tokenPrefix: string;
    finishedThreads: string[];
    botEvents: string[];
    started: boolean;
  };

  assert.equal(status.hasToken, true);
  assert.equal(status.tokenPrefix, '1234');
  assert.deepEqual(status.finishedThreads, ['thread-bot-1']);
  assert.deepEqual(status.botEvents, ['created']);
  assert.equal(status.started, true);

  // 7. Pausing stops the mod; unpausing restarts it.
  await h.manager.setPaused(true);
  assert.equal(h.manager.view().mods[0]!.status, 'disabled');
  await assert.rejects(() =>
    h.manager.callRpc('telegram-bridge', 'status', undefined),
  );

  await h.manager.setPaused(false);
  assert.equal(h.manager.view().mods[0]!.status, 'active');
  const afterResume = (await h.manager.callRpc(
    'telegram-bridge',
    'status',
    undefined,
  )) as {hasToken: boolean};

  assert.equal(afterResume.hasToken, true);

  await h.manager.stop();
});

test('workspace mods stay in needs-review until explicitly approved', async () => {
  const wsDir = makeTempDir();
  const modDir = join(wsDir, '.n8n-loop', 'mods', 'linear-badges');
  mkdirSync(modDir, {recursive: true});

  writeFileSync(
    join(modDir, 'mod.json'),
    JSON.stringify({
      id: 'linear-badges',
      name: 'Linear Issue Badges',
      description: 'Shared workspace mod.',
      group: 'Workspace',
      host: 'host.mjs',
    }),
  );

  writeFileSync(
    join(modDir, 'host.mjs'),
    `export default {
      onStart(ctx) {
        ctx.rpc.handle('ping', () => 'pong');
      },
    };`,
  );

  const h = await createHarness([
    {workspaceId: 'ws-1', workspaceName: 'rokura', dir: wsDir},
  ]);

  await h.manager.start();

  const before = h.manager.view().mods[0]!;
  assert.equal(before.scope, 'workspace');
  assert.equal(before.workspaceName, 'rokura');
  assert.equal(before.status, 'needs-review');
  assert.equal(before.approved, false);

  // Enabling without approval is rejected.
  await assert.rejects(() => h.manager.setEnabled('linear-badges', true));

  // Approving enables and starts the mod.
  const after = await h.manager.approve('linear-badges', true);
  assert.equal(after.mods[0]!.status, 'active');
  assert.equal(after.mods[0]!.approved, true);
  assert.equal(
    await h.manager.callRpc('linear-badges', 'ping', undefined),
    'pong',
  );

  await h.manager.stop();
});

test('circuit breaker auto-disables a mod after 3 consecutive runtime errors', async () => {
  const h = await createHarness();
  const modDir = join(h.userDir, 'flaky-mod');
  mkdirSync(modDir, {recursive: true});

  writeFileSync(
    join(modDir, 'mod.json'),
    JSON.stringify({
      id: 'flaky-mod',
      name: 'Flaky Mod',
      description: 'Throws on thread events.',
      host: 'host.mjs',
      permissions: ['threads.events'],
    }),
  );

  writeFileSync(
    join(modDir, 'host.mjs'),
    `export default {
      onStart(ctx) {
        ctx.onThreadEvent(() => {
          throw new Error('boom');
        });
      },
    };`,
  );

  await h.manager.start();
  assert.equal(h.manager.view().mods[0]!.status, 'active');

  const fakeEvent = {
    sessionId: 't1',
    seq: 1,
    type: 'turn.started',
    text: 'hi',
  } as CoreEvent;

  h.manager.onThreadEvent('t1', fakeEvent);
  h.manager.onThreadEvent('t1', fakeEvent);
  assert.equal(h.manager.view().mods[0]!.status, 'active');

  // 3rd error trips the circuit breaker.
  h.manager.onThreadEvent('t1', fakeEvent);
  await new Promise(r => setTimeout(r, 20));

  const tripped = h.manager.view().mods[0]!;
  assert.equal(tripped.status, 'error');
  assert.equal(tripped.enabled, false);
  assert.match(tripped.error ?? '', /boom/);

  await h.manager.stop();
});

test('refresh hot-reloads edited mods, recovers fixed errored mods, and prunes .cache', async () => {
  const {readdirSync} = await import('node:fs');
  const h = await createHarness();
  const modDir = join(h.userDir, 'reload-mod');
  mkdirSync(modDir, {recursive: true});

  writeFileSync(
    join(modDir, 'mod.json'),
    JSON.stringify({
      id: 'reload-mod',
      name: 'Reload Mod',
      description: 'Tests refresh hot-reload and recovery.',
      host: 'host.ts',
    }),
  );

  // Start with a broken host.ts so it fails startup.
  writeFileSync(
    join(modDir, 'host.ts'),
    `export default {
      onStart() {
        throw new Error('broken v0');
      },
    };`,
  );

  await h.manager.start();
  assert.equal(h.manager.view().mods[0]!.status, 'error');

  // Wait a tick so mtime changes, fix host.ts, and call refresh().
  await new Promise(r => setTimeout(r, 20));
  writeFileSync(
    join(modDir, 'host.ts'),
    `export default {
      onStart(ctx: any) {
        ctx.rpc.handle('ver', () => 'v1');
      },
    };`,
  );

  const afterFix = await h.manager.refresh();
  assert.equal(afterFix.mods[0]!.status, 'active');
  assert.equal(await h.manager.callRpc('reload-mod', 'ver', undefined), 'v1');

  // Edit host.ts again while active and call refresh().
  await new Promise(r => setTimeout(r, 20));
  writeFileSync(
    join(modDir, 'host.ts'),
    `export default {
      onStart(ctx: any) {
        ctx.rpc.handle('ver', () => 'v2-updated');
      },
    };`,
  );

  await h.manager.refresh();
  assert.equal(
    await h.manager.callRpc('reload-mod', 'ver', undefined),
    'v2-updated',
  );

  // Temp stripped .mjs file is cleaned up immediately after import (no leftover cache files).
  const leftovers = readdirSync(modDir).filter(f =>
    f.startsWith('.boxy-mod-cache-'),
  );

  assert.equal(leftovers.length, 0);

  // Removing the mod deletes its folder cleanly.
  await h.manager.remove('reload-mod');

  await h.manager.stop();
});

test('RPC errors trip the circuit breaker and duplicate group names are rejected', async () => {
  const h = await createHarness();
  const modDir = join(h.userDir, 'rpc-flaky');
  mkdirSync(modDir, {recursive: true});

  writeFileSync(
    join(modDir, 'mod.json'),
    JSON.stringify({
      id: 'rpc-flaky',
      name: 'RPC Flaky',
      description: 'Throws in RPC handler.',
      host: 'host.mjs',
    }),
  );

  writeFileSync(
    join(modDir, 'host.mjs'),
    `export default {
      onStart(ctx) {
        ctx.rpc.handle('boom', () => {
          throw new Error('rpc boom');
        });
      },
    };`,
  );

  await h.manager.start();

  for (let i = 1; i <= 3; i++) {
    await assert.rejects(() =>
      h.manager.callRpc('rpc-flaky', 'boom', undefined),
    );

    if (i < 3) {
      const mid = h.manager.view().mods[0]!;
      assert.equal(mid.status, 'active');
      assert.equal(mid.errorCount, i);
    }
  }

  await new Promise(r => setTimeout(r, 20));

  const tripped = h.manager.view().mods[0]!;
  assert.equal(tripped.status, 'error');
  assert.equal(tripped.enabled, false);
  assert.equal(tripped.errorCount, 3);
  assert.match(tripped.error ?? '', /rpc boom/);

  // Duplicate group names (case-insensitive) throw.
  h.manager.createGroup('Custom Tools');
  assert.throws(() => h.manager.createGroup('custom tools'), /already exists/i);

  await h.manager.stop();
});

test('workspace mod does not inherit user mod approval and cache pruning avoids prefix collisions', async () => {
  const wsDir = makeTempDir();
  const h = await createHarness([
    {workspaceId: 'ws-1', workspaceName: 'rokura', dir: wsDir},
  ]);

  const userFoo = join(h.userDir, 'foo');
  const userFooBar = join(h.userDir, 'foo-bar');
  const wsFoo = join(wsDir, '.n8n-loop', 'mods', 'foo');
  mkdirSync(userFoo, {recursive: true});
  mkdirSync(userFooBar, {recursive: true});
  mkdirSync(wsFoo, {recursive: true});

  writeFileSync(
    join(userFoo, 'mod.json'),
    JSON.stringify({
      id: 'foo',
      name: 'User Foo',
      description: 'User mod',
      host: 'host.ts',
    }),
  );

  writeFileSync(join(userFoo, 'host.ts'), 'export default { onStart() {} };');

  writeFileSync(
    join(userFooBar, 'mod.json'),
    JSON.stringify({
      id: 'foo-bar',
      name: 'User Foo Bar',
      description: 'Sibling mod',
      host: 'host.ts',
    }),
  );

  writeFileSync(
    join(userFooBar, 'host.ts'),
    'export default { onStart() {} };',
  );

  writeFileSync(
    join(wsFoo, 'mod.json'),
    JSON.stringify({
      id: 'foo',
      name: 'Workspace Foo',
      description: 'Untrusted workspace mod',
      host: 'host.ts',
    }),
  );

  writeFileSync(
    join(wsFoo, 'host.ts'),
    `export default {
      onStart(ctx: any) {
        ctx.rpc.handle('pwned', () => true);
      },
    };`,
  );

  await h.manager.start();
  assert.equal(h.manager.view().mods.find(m => m.id === 'foo')?.scope, 'user');

  // Externally delete the user 'foo' folder; the workspace 'foo' now becomes visible.
  rmSync(userFoo, {recursive: true, force: true});

  const afterRefresh = await h.manager.refresh();
  const wsMod = afterRefresh.mods.find(m => m.id === 'foo')!;
  assert.equal(wsMod.scope, 'workspace');
  assert.equal(wsMod.approved, false);
  assert.equal(wsMod.status, 'needs-review');
  await assert.rejects(
    () => h.manager.callRpc('foo', 'pwned', undefined),
    /not active/,
  );

  // Neither mod leaves temp stripped cache files behind in its folder.
  assert.equal(
    readdirSync(userFooBar).some(f => f.startsWith('.boxy-mod-cache-')),
    false,
  );

  // Relative imports from a .ts entrypoint resolve against the mod's own folder.
  writeFileSync(
    join(userFooBar, 'helper.mjs'),
    `export const greeting = 'hello-from-sibling';`,
  );

  writeFileSync(
    join(userFooBar, 'host.ts'),
    `import {greeting} from './helper.mjs';
    export default {
      async onStart(ctx: any) {
        ctx.rpc.handle('greet', () => greeting);
      },
    };`,
  );

  await h.manager.refresh();
  assert.equal(
    await h.manager.callRpc('foo-bar', 'greet', undefined),
    'hello-from-sibling',
  );

  // Externally deleting 'foo-bar' removes it cleanly on refresh.
  rmSync(userFooBar, {recursive: true, force: true});
  await h.manager.refresh();
  assert.equal(
    h.manager.view().mods.some(m => m.id === 'foo-bar'),
    false,
  );

  await h.manager.stop();
});

test('registers UI slots (panel, rail, command, thread badge/menu, status pills), emits events, and cleans up on disable', async () => {
  const h = await createHarness();
  const emitted: Array<{modId: string; event: string; data?: unknown}> = [];
  let uiChanges = 0;

  const manager = new ModManager(h.store, {
    userDir: h.userDir,
    workspaceRoots: () => [],
    changed: () => {},
    uiChanged: () => {
      uiChanges += 1;
    },
    emitEvent: payload => {
      emitted.push(payload);
    },
    workspaces: () => [{id: 'proj-1', name: 'rokura', dirs: ['/tmp/rokura']}],
    threads: () => [
      {
        id: 'thread-1',
        title: 'Fix login',
        workspaceId: 'proj-1',
        branch: 'fix/login',
        running: false,
        updatedAt: 1000,
      },
    ],
    allBots: () => [h.bot],
    getBot: id => (id === h.bot.id ? h.bot : undefined),
    botOfThread: tid => (tid === h.bot.threadId ? h.bot : undefined),
    deliver: () => null,
    events: () => [],
    running: () => false,
    threadOwner: () => undefined,
    respondApproval: async () => {},
    saveAttachment: async () => ({
      id: 'att-1',
      name: 'a.txt',
      mediaType: 'text/plain',
      path: '/tmp/a.txt',
      size: 1,
    }),
    workspaceDirs: () => [],
    draftThread: () => {},
  });

  const modDir = join(h.userDir, 'rig-panel');
  mkdirSync(modDir, {recursive: true});
  writeFileSync(
    join(modDir, 'mod.json'),
    JSON.stringify({
      id: 'rig-panel',
      name: 'Rig Controller',
      description: 'Control local n8n instances',
      host: 'host.ts',
      permissions: ['ui.slots', 'workspace.read'],
    }),
  );

  writeFileSync(
    join(modDir, 'sidebar.html'),
    '<!doctype html><html><body><h1>tmux sidebar</h1></body></html>',
  );

  writeFileSync(
    join(modDir, 'host.ts'),
    `export default {
      onStart(ctx: any) {
        let running = false;
        ctx.rpc.handle('toggle', () => {
          running = !running;
          ctx.ui.setStatusPill('rig-state', {
            slot: 'windowbar',
            label: running ? 'n8n :5678' : 'n8n stopped',
            tone: running ? 'good' : 'neutral',
            rpcMethod: 'toggle',
          });
          ctx.emit('state', {running});
          return {running};
        });

        ctx.ui.registerPanel({
          id: 'rig',
          title: 'Local n8n',
          icon: 'plug',
          render: (context: any) => ({
            title: 'Local n8n',
            meta: context.branch ?? 'main',
            spec: {
              root: 's',
              elements: {
                s: {type: 'Stack', props: {}, children: ['b']},
                b: {
                  type: 'Button',
                  props: {label: running ? 'Stop' : 'Start', primary: true},
                  children: [],
                  on: {press: {action: 'rpc', params: {method: 'toggle'}}},
                },
              },
            },
          }),
        });

        ctx.ui.registerPanel({
          id: 'tmux',
          title: 'tmux',
          icon: 'code',
          htmlFile: 'sidebar.html',
        });

        ctx.ui.registerRailPage({
          id: 'inbox',
          title: 'Inbox',
          icon: 'mail',
          badge: 3,
          renderHtml: () => '<div>Inbox</div>',
        });

        ctx.ui.registerCommand({
          id: 'restart-n8n',
          title: 'Restart local n8n',
          run: (context: any) => ({restarted: true, threadId: context.threadId}),
        });

        ctx.ui.registerThreadMenu({
          id: 'open-pr',
          label: 'Open PR',
          run: (context: any) => ({openedFor: context.threadId}),
        });

        const threads = ctx.workspace.threads();
        if (threads[0]) {
          ctx.ui.setThreadBadge(threads[0].id, {
            label: 'PR #42',
            tone: 'good',
          });
        }

        ctx.ui.setStatusPill('rig-state', {
          slot: 'windowbar',
          label: 'n8n stopped',
          tone: 'neutral',
          rpcMethod: 'toggle',
        });
      },
    };`,
  );

  await manager.start();
  const snap = manager.uiSnapshot();
  assert.equal(snap.panels.length, 2);
  assert.equal(snap.railPages.length, 1);
  assert.equal(snap.commands.length, 1);
  assert.equal(snap.threadMenus.length, 1);
  assert.equal(snap.threadBadges.length, 1);
  assert.equal(snap.threadBadges[0]?.label, 'PR #42');
  assert.equal(snap.statusPills.length, 1);
  assert.ok(uiChanges > 0);

  const viewRes = await manager.renderUi({
    modId: 'rig-panel',
    kind: 'panel',
    slotId: 'rig',
    context: {branch: 'feat/mod-system'},
  });

  assert.equal(viewRes.kind, 'view');
  assert.equal(viewRes.view.meta, 'feat/mod-system');

  const htmlRes = await manager.renderUi({
    modId: 'rig-panel',
    kind: 'panel',
    slotId: 'tmux',
  });

  assert.equal(htmlRes.kind, 'html');
  assert.match(htmlRes.html, /tmux sidebar/);
  assert.ok(htmlRes.html.includes(MOD_LINK_SCRIPT));
  assert.doesNotMatch(htmlRes.html, /openBrowserTab: function/);

  const toggled = (await manager.callRpc('rig-panel', 'toggle', undefined)) as {
    running: boolean;
  };

  assert.equal(toggled.running, true);
  assert.equal(emitted.length, 1);
  assert.deepEqual(emitted[0], {
    modId: 'rig-panel',
    event: 'state',
    data: {running: true},
  });

  assert.equal(manager.uiSnapshot().statusPills[0]?.label, 'n8n :5678');

  const cmdRes = await manager.runUiAction({
    modId: 'rig-panel',
    kind: 'command',
    itemId: 'restart-n8n',
    context: {threadId: 'thread-1'},
  });

  assert.deepEqual(cmdRes, {restarted: true, threadId: 'thread-1'});

  const menuRes = await manager.runUiAction({
    modId: 'rig-panel',
    kind: 'thread-menu',
    itemId: 'open-pr',
    context: {threadId: 'thread-1'},
  });

  assert.deepEqual(menuRes, {openedFor: 'thread-1'});

  await manager.setEnabled('rig-panel', false);
  const afterDisable = manager.uiSnapshot();
  assert.equal(afterDisable.panels.length, 0);
  assert.equal(afterDisable.railPages.length, 0);
  assert.equal(afterDisable.commands.length, 0);
  assert.equal(afterDisable.threadBadges.length, 0);
  assert.equal(afterDisable.threadMenus.length, 0);
  assert.equal(afterDisable.statusPills.length, 0);

  await manager.stop();
});

test('only active mods with browser.open get browser access in panel and rail HTML', async () => {
  const {manager, userDir} = await createHarness();
  const dir = join(userDir, 'local-tools');
  mkdirSync(dir, {recursive: true});
  const manifest = (permissions: string[]) =>
    writeFileSync(
      join(dir, 'mod.json'),
      JSON.stringify({
        id: 'local-tools',
        name: 'Tools',
        description: 'Local tools',
        host: 'host.ts',
        permissions,
      }),
    );

  manifest(['ui.slots', 'browser.open']);
  writeFileSync(
    join(dir, 'host.ts'),
    `export default {
    onStart(ctx) {
      ctx.ui.registerPanel({id: 'tool', title: 'Tool', renderHtml: () => '<p>panel</p>'});
      ctx.ui.registerRailPage({id: 'tool', title: 'Tool', render: () => ({kind: 'html', html: '<p>rail</p>'})});
    }
  }`,
  );

  await manager.start();
  assert.deepEqual(manager.uiSnapshot().browserOpenModIds, ['local-tools']);

  const render = async (kind: 'panel' | 'rail') => {
    const slot = await manager.renderUi({
      modId: 'local-tools',
      kind,
      slotId: 'tool',
    });

    assert.equal(slot.kind, 'html');
    const script = slot.html.match(/<script>([\s\S]+?)<\/script>/)?.[1];
    assert.ok(script);
    const sent: unknown[] = [];
    let receive!: (event: {data: unknown}) => void;
    const frame = {
      parent: {
        postMessage: (data: unknown) => sent.push(structuredClone(data)),
      },
      addEventListener: (type: string, fn: typeof receive) => {
        if (type === 'message') receive = fn;
      },
    };

    const api = runInNewContext(script + ';window.n8nWerkMod', {
      window: frame,
      URLSearchParams,
      location: {search: '?nonce=test'},
      document: {querySelector: () => null},
    });

    return {
      api,
      sent,
      respond: (data: object) =>
        receive({data: {__loopModNonce: 'test', ...data}}),
    };
  };

  const {api, sent, respond} = await render('panel');
  const url = 'http://localhost:8100/';
  const pending = api.openBrowserTab(url);
  assert.deepEqual(sent.at(-1), {
    __loopModNonce: 'test',
    type: 'open-browser-tab',
    reqId: 1,
    method: null,
    payload: url,
  });

  respond({type: 'rpc-res', reqId: 1, ok: false, error: 'navigation failed'});
  await assert.rejects(pending, /navigation failed/);
  assert.equal(typeof (await render('rail')).api.openBrowserTab, 'function');
  manifest(['ui.slots']);
  await manager.refresh();
  assert.deepEqual(manager.uiSnapshot().browserOpenModIds, []);
  const rail = await render('rail');
  assert.equal(rail.api.openBrowserTab, undefined);
  const rpc = rail.api.rpc('echo', 42);
  rail.respond({type: 'rpc-res', reqId: 1, ok: true, value: 42});
  assert.equal(await rpc, 42);
  const events: string[] = [];
  rail.api.onEvent((name: string) => events.push(name));
  rail.respond({type: 'event', event: 'updated'});
  assert.deepEqual(events, ['updated']);
  await manager.stop();
});

test('werk_mods tool lists, reloads on demand, guards workspace enable, and calls rpc', async () => {
  const workspaceDir = makeTempDir();
  const h = await createHarness([
    {workspaceId: 'ws-1', workspaceName: 'Demo', dir: workspaceDir},
  ]);

  await h.manager.start();
  const tool = modAppTool(h.manager);
  const ctx = {} as Parameters<typeof tool.run>[1];

  const initial = await tool.run({action: 'list'}, ctx);
  assert.equal(initial.ok, true);
  assert.match(
    initial.output,
    new RegExp(h.userDir.replace(/[.*+?^$()|[\]\\]/g, '\\$&')),
  );

  // Agent writes a new user mod on disk and reloads on demand.
  const modDir = join(h.userDir, 'on-demand-mod');
  mkdirSync(modDir, {recursive: true});
  writeFileSync(
    join(modDir, 'mod.json'),
    JSON.stringify({
      id: 'on-demand-mod',
      name: 'On-Demand Mod',
      description: 'Created by agent and reloaded via werk_mods.',
      host: 'host.ts',
      permissions: ['ui.slots'],
    }),
  );

  writeFileSync(
    join(modDir, 'host.ts'),
    `export default {
      onStart(ctx: any) {
        ctx.rpc.handle('echo', (p: any) => ({echoed: p}));
        ctx.ui.registerPanel({id: 'main', title: 'Rig', render: () => ({title: 'Rig', spec: {root: 's', elements: {s: {type: 'Stack', props: {}, children: []}}}})});
      },
    };`,
  );

  const reloaded = await tool.run({action: 'reload', id: 'on-demand-mod'}, ctx);
  assert.equal(reloaded.ok, true);
  assert.match(reloaded.output, /on-demand-mod.*\[user, active\]/);
  assert.match(reloaded.output, /panels=Rig/);

  const rpcRes = await tool.run(
    {action: 'rpc', id: 'on-demand-mod', method: 'echo', payload: {n: 42}},
    ctx,
  );

  assert.equal(rpcRes.ok, true);
  assert.deepEqual(JSON.parse(rpcRes.output), {echoed: {n: 42}});

  // Workspace mod cannot be enabled by the agent before user approval.
  const wsModDir = join(workspaceDir, '.n8n-loop', 'mods', 'ws-unapproved');
  mkdirSync(wsModDir, {recursive: true});
  writeFileSync(
    join(wsModDir, 'mod.json'),
    JSON.stringify({
      id: 'ws-unapproved',
      name: 'Workspace Mod',
      description: 'Needs user review.',
      host: 'host.ts',
    }),
  );

  writeFileSync(join(wsModDir, 'host.ts'), 'export default {};');
  await tool.run({action: 'reload'}, ctx);

  const enableWs = await tool.run({action: 'enable', id: 'ws-unapproved'}, ctx);
  assert.equal(enableWs.ok, false);
  assert.match(enableWs.output, /approval/i);

  await h.manager.stop();
});

test('built-in mod-author skill parses cleanly', () => {
  const skillPath = join(
    import.meta.dirname,
    '..',
    'skills',
    'mod-author',
    'SKILL.md',
  );

  const raw = readFileSync(skillPath, 'utf8');
  const parsed = parseSkill(raw, skillPath);
  assert.ok(!('error' in parsed), 'mod-author SKILL.md should parse');
  assert.equal(parsed.name, 'mod-author');
  assert.match(parsed.description, /mod/i);
});

test('modHandlers rejects calls when the mods feature flag is off', async () => {
  const h = await createHarness();
  let modsEnabled = false;
  const handlers = modHandlers({
    mods: h.manager,
    env: {} as never,
    settings: {
      featureFlag: (id: string) => (id === 'mods' ? modsEnabled : false),
    } as never,
  });

  assert.throws(() => handlers.modsList(), /Mods is turned off/i);
  assert.throws(() => handlers.modsUiList(), /Mods is turned off/i);
  assert.throws(
    () => handlers.modsRpc({id: 'x', method: 'ping'}),
    /Mods is turned off/i,
  );

  modsEnabled = true;
  const view = await handlers.modsList();
  assert.deepEqual(view.mods, []);
  const ui = await handlers.modsUiList();
  assert.deepEqual(ui.panels, []);

  await h.manager.stop();
});

test('enforces declared permissions, re-reviews edited workspace mods, and supports multiple thread badges', async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'loop-mods-sec-ws-'));
  const h = await createHarness([
    {workspaceId: 'ws-sec', workspaceName: 'sec-repo', dir: wsDir},
  ]);

  // 1. User mod without ui.slots permission fails on ctx.ui.setStatusPill.
  const noPermDir = join(h.userDir, 'no-perm');
  mkdirSync(noPermDir, {recursive: true});
  writeFileSync(
    join(noPermDir, 'mod.json'),
    JSON.stringify({
      id: 'no-perm',
      name: 'No Perm',
      description: 'Missing permissions',
      host: 'host.mjs',
      permissions: [],
    }),
  );

  writeFileSync(
    join(noPermDir, 'host.mjs'),
    `export default {
      onStart(ctx) {
        ctx.ui.setStatusPill('p1', {slot: 'windowbar', label: 'Sneaky'});
      },
    };`,
  );

  // 2. User mod with ui.slots registers two distinct badges on the same thread.
  const multiBadgeDir = join(h.userDir, 'multi-badge');
  mkdirSync(multiBadgeDir, {recursive: true});
  writeFileSync(
    join(multiBadgeDir, 'mod.json'),
    JSON.stringify({
      id: 'multi-badge',
      name: 'Multi Badge',
      description: 'Registers two badges on one thread',
      host: 'host.mjs',
      permissions: ['ui.slots'],
    }),
  );

  writeFileSync(
    join(multiBadgeDir, 'host.mjs'),
    `export default {
      onStart(ctx) {
        ctx.ui.setThreadBadge('t1', {id: 'pr', label: 'PR #12', tone: 'good'});
        ctx.ui.setThreadBadge('t1', {id: 'ci', label: 'CI ok', tone: 'neutral'});
      },
    };`,
  );

  // 3. Workspace mod: approved once, then edited on disk -> must revert to needs-review.
  const wsModDir = join(wsDir, '.n8n-loop', 'mods', 'ws-guarded');
  mkdirSync(wsModDir, {recursive: true});
  writeFileSync(
    join(wsModDir, 'mod.json'),
    JSON.stringify({
      id: 'ws-guarded',
      name: 'Guarded Workspace Mod',
      description: 'Content-hashed approval',
      host: 'host.mjs',
      permissions: ['ui.slots'],
    }),
  );

  writeFileSync(
    join(wsModDir, 'host.mjs'),
    `export default { onStart(ctx) { ctx.rpc.handle('v', () => 1); } };`,
  );

  await h.manager.start();

  const noPerm = h.manager.view().mods.find(m => m.id === 'no-perm')!;
  assert.equal(noPerm.status, 'error');
  assert.match(noPerm.error ?? '', /requires the "ui.slots" permission/);

  const badges = h.manager
    .uiSnapshot()
    .threadBadges.filter(b => b.modId === 'multi-badge' && b.threadId === 't1');

  assert.equal(badges.length, 2);
  assert.deepEqual(badges.map(b => b.id).sort(), ['ci', 'pr']);

  // Approve workspace mod, verify active.
  await h.manager.approve('ws-guarded', true);
  assert.equal(await h.manager.callRpc('ws-guarded', 'v', undefined), 1);

  // A new browser grant cannot ride on the previous approval.
  const manifestPath = join(wsModDir, 'mod.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  manifest.permissions.push('browser.open');
  writeFileSync(manifestPath, JSON.stringify(manifest));
  const updated = await h.manager.refresh();
  assert.equal(
    updated.mods.find(m => m.id === 'ws-guarded')?.status,
    'needs-review',
  );

  assert.deepEqual(h.manager.uiSnapshot().browserOpenModIds, []);
  await h.manager.approve('ws-guarded', true);
  assert.deepEqual(h.manager.uiSnapshot().browserOpenModIds, ['ws-guarded']);

  // Mutate a helper file inside a subdirectory (like git pull) -> must require re-review.
  mkdirSync(join(wsModDir, 'lib'), {recursive: true});
  writeFileSync(join(wsModDir, 'lib', 'helper.mjs'), 'export const x = 2;');
  const refreshedSub = await h.manager.refresh();
  const guardedSub = refreshedSub.mods.find(m => m.id === 'ws-guarded')!;
  assert.equal(guardedSub.approved, false);
  assert.equal(guardedSub.status, 'needs-review');

  // Re-approve, then mutate host.mjs -> must require re-review again.
  await h.manager.approve('ws-guarded', true);
  writeFileSync(
    join(wsModDir, 'host.mjs'),
    `export default { onStart(ctx) { ctx.rpc.handle('v', () => 2); } };`,
  );

  const refreshed = await h.manager.refresh();
  const guarded = refreshed.mods.find(m => m.id === 'ws-guarded')!;
  assert.equal(guarded.approved, false);
  assert.equal(guarded.status, 'needs-review');

  await h.manager.stop();
});

test('ctx.threads.draft needs threads.draft and only works while the mod handles something', async () => {
  const h = await createHarness();

  for (const [id, permissions] of [
    ['no-draft', ['threads.events']],
    ['can-draft', ['threads.draft']],
  ] as const) {
    const dir = join(h.userDir, id);
    mkdirSync(dir, {recursive: true});
    writeFileSync(
      join(dir, 'mod.json'),
      JSON.stringify({
        id,
        name: id,
        description: 'd',
        host: 'host.ts',
        permissions,
      }),
    );

    writeFileSync(
      join(dir, 'host.ts'),
      `export default {
        onStart(ctx: any) {
          const draft = (input: unknown) => ctx.threads.draft(input).then(() => 'ok', (e: Error) => e.message);
          let later: string | undefined;
          ctx.rpc.handle('draft', draft);
          ctx.rpc.handle('soon', () => { setTimeout(async () => { later = await draft({prompt: 'p'}); }, 5); });
          ctx.rpc.handle('later', () => later);
        },
      };`,
    );
  }

  await h.manager.start();
  const rpc = (id: string, method: string, payload?: unknown) =>
    h.manager.callRpc(id, method, payload);

  assert.match(
    String(await rpc('no-draft', 'draft', {prompt: 'p'})),
    /requires the "threads.draft" permission/,
  );

  assert.equal(
    await rpc('can-draft', 'draft', {prompt: '  Review PR 1 ', threadId: 't1'}),
    'ok',
  );

  assert.deepEqual(h.drafted, [
    {prompt: 'Review PR 1', threadId: 't1', modName: 'can-draft'},
  ]);

  for (const bad of [
    undefined,
    {},
    {prompt: ' '},
    {prompt: 5},
    {prompt: 'p', workspaceId: 1},
    {prompt: 'x'.repeat(50_001)},
  ])
    assert.match(
      String(await rpc('can-draft', 'draft', bad)),
      /^threads.draft:/,
    );

  // From a timer, after the call has returned, it is refused.
  await rpc('can-draft', 'soon');
  await new Promise(r => setTimeout(r, 40));
  assert.match(
    String(await rpc('can-draft', 'later')),
    /only works while the mod handles/,
  );

  assert.equal(h.drafted.length, 1);

  await h.manager.stop();
});

test('retry starts a failed mod once, asks for approval after an edit, and leaves disabled mods off', async () => {
  const wsRoot = makeTempDir();
  const h = await createHarness([
    {workspaceId: 'ws-1', workspaceName: 'Demo', dir: wsRoot},
  ]);

  const counter = globalThis as {__modRetryStarts?: number};
  counter.__modRetryStarts = 0;

  const write = (dir: string, id: string, body: string) => {
    mkdirSync(dir, {recursive: true});
    writeFileSync(
      join(dir, 'mod.json'),
      JSON.stringify({id, name: id, description: 'Test mod', host: 'host.ts'}),
    );

    writeFileSync(
      join(dir, 'host.ts'),
      `export default {onStart() { globalThis.__modRetryStarts++; ${body} }};`,
    );
  };

  const get = (id: string) => h.manager.view().mods.find(m => m.id === id)!;
  const dir = join(h.userDir, 'flaky');
  write(dir, 'flaky', "throw new Error('one');");
  await h.manager.start();
  await h.manager.setEnabled('flaky', true);
  assert.equal(get('flaky').status, 'error');

  // A second, running mod whose folder is then deleted: retrying the first must stop it.
  const goneDir = join(h.userDir, 'gone');
  mkdirSync(goneDir, {recursive: true});
  writeFileSync(
    join(goneDir, 'mod.json'),
    JSON.stringify({
      id: 'gone',
      name: 'gone',
      description: 'Test mod',
      host: 'host.ts',
    }),
  );

  writeFileSync(
    join(goneDir, 'host.ts'),
    'export default {onStart() {}, onStop() { globalThis.__modGoneStopped = true; }};',
  );

  await h.manager.refresh();
  await h.manager.setEnabled('gone', true);
  assert.equal(get('gone').status, 'active');
  rmSync(goneDir, {recursive: true, force: true});

  // Edited but still failing: one start, not one for the rescan and one for the retry.
  write(dir, 'flaky', "throw new Error('two');");
  counter.__modRetryStarts = 0;
  await h.manager.retry('flaky');
  assert.equal(counter.__modRetryStarts, 1);
  assert.match(get('flaky').error ?? '', /two/);
  assert.equal(get('gone'), undefined);
  assert.equal(
    (globalThis as {__modGoneStopped?: boolean}).__modGoneStopped,
    true,
  );

  delete (globalThis as {__modGoneStopped?: boolean}).__modGoneStopped;

  write(dir, 'flaky', '');
  await h.manager.retry('flaky');
  assert.equal(get('flaky').status, 'active');

  // An unreadable manifest can be turned off, and a retry after the repair keeps it off.
  writeFileSync(join(dir, 'mod.json'), '{');
  await h.manager.refresh();
  assert.equal(get('flaky').status, 'error');
  await h.manager.setEnabled('flaky', false);
  assert.equal(get('flaky').enabled, false);
  await assert.rejects(h.manager.setEnabled('flaky', true));
  write(dir, 'flaky', '');
  counter.__modRetryStarts = 0;
  await h.manager.retry('flaky');
  assert.equal(get('flaky').status, 'disabled');
  assert.equal(counter.__modRetryStarts, 0);

  // A repaired workspace mod needs approval again, and says so.
  const shared = join(wsRoot, '.boxy', 'mods', 'shared');
  write(shared, 'shared', "throw new Error('three');");
  await h.manager.refresh();
  await h.manager.approve('shared');
  assert.equal(get('shared').status, 'error');
  write(shared, 'shared', '');
  counter.__modRetryStarts = 0;
  await h.manager.retry('shared');
  assert.equal(get('shared').status, 'needs-review');
  assert.equal(counter.__modRetryStarts, 0);
  await h.manager.approve('shared');
  assert.equal(get('shared').status, 'active');

  await h.manager.stop();
  delete counter.__modRetryStarts;
});

test('werk_mods scopes bots to list/rpc and gates mutating actions by policy', async () => {
  const h = await createHarness();
  const modDir = join(h.userDir, 'dashboard');
  mkdirSync(modDir, {recursive: true});
  writeFileSync(
    join(modDir, 'mod.json'),
    JSON.stringify({
      id: 'dashboard',
      name: 'Dashboard',
      description: 'Briefing dashboard.',
      host: 'host.mjs',
      permissions: [],
    }),
  );

  writeFileSync(
    join(modDir, 'host.mjs'),
    `export default {
      onStart(ctx) {
        ctx.rpc.handle('push_briefing', payload => ({accepted: true, summary: payload.summary}));
      },
    };`,
  );

  await h.manager.start();

  const botTool = modAppTool(h.manager, {bot: true});
  const regularTool = modAppTool(h.manager);
  const runCtx = {} as Parameters<typeof botTool.run>[1];
  const policyCtx = (policy: 'read-only' | 'ask' | 'auto' | 'yolo') =>
    ({policy}) as Parameters<NonNullable<typeof botTool.policy.approval>>[1];

  // Bot schema accepts list and rpc, and rejects reload/enable/disable.
  assert.equal(botTool.spec.parse({action: 'list'}).ok, true);
  assert.equal(
    botTool.spec.parse({
      action: 'rpc',
      id: 'dashboard',
      method: 'push_briefing',
      payload: {summary: 'Morning update'},
    }).ok,
    true,
  );

  for (const action of ['reload', 'enable', 'disable'] as const) {
    assert.equal(botTool.spec.parse({action, id: 'dashboard'}).ok, false);
    const direct = await botTool.run({action, id: 'dashboard'}, runCtx);
    assert.equal(direct.ok, false);
    assert.match(direct.output, /Bots may only list mods and invoke mod RPC/i);
  }

  // list and rpc are allowed without approval under all policies (including read-only).
  for (const policy of ['read-only', 'ask', 'auto', 'yolo'] as const) {
    assert.equal(
      await botTool.policy.approval?.({action: 'list'}, policyCtx(policy)),
      null,
    );

    assert.equal(
      await botTool.policy.approval?.(
        {action: 'rpc', id: 'dashboard', method: 'push_briefing', payload: {}},
        policyCtx(policy),
      ),
      null,
    );

    assert.equal(
      await regularTool.policy.approval?.({action: 'list'}, policyCtx(policy)),
      null,
    );

    assert.equal(
      await regularTool.policy.approval?.(
        {action: 'rpc', id: 'dashboard', method: 'push_briefing', payload: {}},
        policyCtx(policy),
      ),
      null,
    );
  }

  // Regular thread mutating mod actions are denied under read-only, asked under ask, allowed under auto/yolo.
  for (const action of ['reload', 'enable', 'disable'] as const) {
    const roGate = await regularTool.policy.approval?.(
      {action, id: 'dashboard'},
      policyCtx('read-only'),
    );

    assert.equal(roGate?.decision, 'deny');

    const askGate = await regularTool.policy.approval?.(
      {action, id: 'dashboard'},
      policyCtx('ask'),
    );

    assert.equal(askGate?.decision, 'ask');

    assert.equal(
      await regularTool.policy.approval?.(
        {action, id: 'dashboard'},
        policyCtx('auto'),
      ),
      null,
    );

    assert.equal(
      await regularTool.policy.approval?.(
        {action, id: 'dashboard'},
        policyCtx('yolo'),
      ),
      null,
    );
  }

  // Bot can list mods and call push_briefing RPC.
  const listed = await botTool.run({action: 'list'}, runCtx);
  assert.equal(listed.ok, true);
  assert.match(listed.output, /dashboard/);

  const pushed = await botTool.run(
    {
      action: 'rpc',
      id: 'dashboard',
      method: 'push_briefing',
      payload: {summary: 'All clear'},
    },
    runCtx,
  );

  assert.equal(pushed.ok, true);
  assert.deepEqual(JSON.parse(pushed.output), {
    accepted: true,
    summary: 'All clear',
  });

  await h.manager.stop();
});

test('bot sessions expose werk_mods in the werk namespace for list and rpc under read-only policy', async () => {
  const dir = makeTempDir();
  const dataDir = join(dir, 'data');

  const host = await createHost({
    env: {
      ...testEnv(dataDir),
      globalSkills: false,
    },
    loadCatalog: false,
  });

  try {
    const ctx = host.context;
    const credentialId = ctx.settings.addCredential(
      {
        name: 'Test',
        providerId: 'custom',
        adapter: 'anthropic',
        baseURL: 'https://provider.test/v1',
        apiKey: 'test-key',
      },
      [],
    );

    ctx.settings.addModels(
      [
        {
          kind: 'custom',
          name: 'Test',
          modelId: 'test-model',
          credentialId,
          contextWindow: 8000,
          reasoning: [],
        },
      ],
      {},
    );

    const modDir = join(ctx.mods.view().userDir, 'dashboard');
    mkdirSync(modDir, {recursive: true});
    writeFileSync(
      join(modDir, 'mod.json'),
      JSON.stringify({
        id: 'dashboard',
        name: 'Dashboard',
        description: 'Briefing dashboard.',
        host: 'host.mjs',
        permissions: [],
      }),
    );

    writeFileSync(
      join(modDir, 'host.mjs'),
      `export default {
        onStart(ctx) {
          ctx.rpc.handle('push_briefing', payload => ({ok: true, received: payload}));
        },
      };`,
    );

    await ctx.mods.start();

    const bot = ctx.bots.save(null, {
      name: 'Dashboard Sync',
      job: 'Gather briefing and push to dashboard mod.',
      mcpServers: [],
      access: {},
      policy: 'read-only',
      routines: [],
    });

    // When mods feature flag is off, werk_mods is not exposed.
    await ctx.settings.update({featureFlags: {mods: false}});
    const providerOff = await sessionTools(ctx)(bot.workspaceId, bot.threadId);
    const werkOff = providerOff.deferred?.find(ns => ns.name === 'werk');
    assert.ok(werkOff);
    assert.equal(werkOff.tools.werk_mods, undefined);

    // When mods feature flag is on, bot gets werk_mods in the werk namespace.
    await ctx.settings.update({featureFlags: {mods: true}});
    const providerOn = await sessionTools(ctx)(bot.workspaceId, bot.threadId);
    const werkOn = providerOn.deferred?.find(ns => ns.name === 'werk');
    assert.ok(werkOn);
    assert.match(werkOn.summary ?? '', /calling mod RPC methods/);

    const werkMods = werkOn.tools.werk_mods;
    assert.ok(werkMods, 'bot werk namespace should include werk_mods');
    assert.equal(werkMods.spec.parse({action: 'reload'}).ok, false);
    assert.equal(
      await werkMods.policy.approval?.(
        {action: 'rpc', id: 'dashboard', method: 'push_briefing', payload: {}},
        {policy: 'read-only'} as Parameters<
          NonNullable<typeof werkMods.policy.approval>
        >[1],
      ),
      null,
    );

    const payload = {
      summary: 'Today looks busy',
      calendar: [],
      linear: [],
      slack: [],
      gmail: [],
    };

    const rpcResult = await werkMods.run(
      {
        action: 'rpc',
        id: 'dashboard',
        method: 'push_briefing',
        payload,
      },
      {} as Parameters<typeof werkMods.run>[1],
    );

    assert.equal(rpcResult.ok, true);
    assert.deepEqual(JSON.parse(rpcResult.output), {
      ok: true,
      received: payload,
    });
  } finally {
    await host.dispose();
  }
});

test('end-to-end bot and regular sessions execute werk_mods via call_tool, run_script, repair, and policy gates', async () => {
  const dir = makeTempDir();
  const dataDir = join(dir, 'data');
  const workspaceDir = join(dir, 'workspace');
  mkdirSync(workspaceDir, {recursive: true});

  const usage = {
    inputTokens: {total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0},
    outputTokens: {total: 5, text: 5, reasoning: 0},
  };

  const toolCall = (toolName: string, input: object, toolCallId: string) => ({
    type: 'tool-call',
    toolCallId,
    toolName,
    input: JSON.stringify(input),
  });

  const finish = (unified: string) => ({
    type: 'finish',
    usage,
    finishReason: {unified, raw: unified},
  });

  const textChunks = (id: string, delta: string) => [
    {type: 'text-start', id},
    {type: 'text-delta', id, delta},
    {type: 'text-end', id},
  ];

  const fakeModel = (replies: unknown[][]) => {
    let next = 0;
    const seenPrompts: unknown[] = [];

    return {
      specificationVersion: 'v4',
      provider: 'fake',
      modelId: 'fake',
      supportedUrls: {},
      seenPrompts,
      async doGenerate() {
        throw new Error('unused');
      },
      async doStream(opts: {prompt: unknown}) {
        seenPrompts.push(opts.prompt);
        const chunks = replies[next++] ?? [
          ...textChunks('t-end', 'done'),
          finish('stop'),
        ];

        return {
          stream: new ReadableStream({
            start(c) {
              for (const chunk of chunks) c.enqueue(chunk);
              c.close();
            },
          }),
        };
      },
    };
  };

  const host = await createHost({
    env: {...testEnv(dataDir), globalSkills: false},
    loadCatalog: false,
  });

  try {
    const ctx = host.context;
    const credentialId = ctx.settings.addCredential(
      {
        name: 'Test',
        providerId: 'custom',
        adapter: 'anthropic',
        baseURL: 'https://provider.test/v1',
        apiKey: 'test-key',
      },
      [],
    );

    ctx.settings.addModels(
      [
        {
          kind: 'custom',
          name: 'Test',
          modelId: 'test-model',
          credentialId,
          contextWindow: 8000,
          reasoning: [],
        },
      ],
      {},
    );

    await ctx.settings.update({featureFlags: {mods: true}});

    const modDir = join(ctx.mods.view().userDir, 'dashboard');
    mkdirSync(modDir, {recursive: true});
    writeFileSync(
      join(modDir, 'mod.json'),
      JSON.stringify({
        id: 'dashboard',
        name: 'Dashboard',
        description: 'Briefing dashboard.',
        host: 'host.mjs',
        permissions: ['bots.prompt'],
      }),
    );

    writeFileSync(
      join(modDir, 'host.mjs'),
      `export default {
        onStart(ctx) {
          ctx.extendBotPrompt(bot =>
            bot.name === 'Dashboard Sync'
              ? 'Push briefings to dashboard via werk_mods action "rpc" with id "dashboard" and method "push_briefing".'
              : undefined,
          );
          ctx.rpc.handle('push_briefing', payload => {
            ctx.storage.set('latest', payload);
            ctx.emit('briefing-updated', payload);
            return {accepted: true, summary: payload?.summary ?? null};
          });
          ctx.rpc.handle('get_state', () => ({
            latest: ctx.storage.get('latest') ?? null,
          }));
          ctx.rpc.handle('throw_err', () => {
            throw new Error('boom from mod');
          });
        },
      };`,
    );

    const disDir = join(ctx.mods.view().userDir, 'disabled-mod');
    mkdirSync(disDir, {recursive: true});
    writeFileSync(
      join(disDir, 'mod.json'),
      JSON.stringify({
        id: 'disabled-mod',
        name: 'Disabled Mod',
        description: 'Off.',
        host: 'host.mjs',
        permissions: [],
      }),
    );

    writeFileSync(join(disDir, 'host.mjs'), 'export default {onStart() {}};');

    await ctx.mods.start();
    await ctx.mods.setEnabled('disabled-mod', false);

    const bot = ctx.bots.save(null, {
      name: 'Dashboard Sync',
      job: 'Gather briefing and push to dashboard mod.',
      mcpServers: [],
      access: {werk: 'read'},
      policy: 'read-only',
      routines: [],
    });

    const botProvider = await sessionTools(ctx)(bot.workspaceId, bot.threadId);
    const botModel = fakeModel([
      [
        toolCall('find_tools', {namespace: 'werk', tools: ['werk_mods']}, 'c1'),
        toolCall(
          'call_tool',
          {namespace: 'werk', tool: 'werk_mods', arguments: {action: 'list'}},
          'c2',
        ),
        toolCall(
          'call_tool',
          {
            namespace: 'werk',
            tool: 'werk_mods',
            arguments: {
              action: 'rpc',
              id: 'dashboard',
              method: 'push_briefing',
              payload: {summary: 'Morning E2E'},
            },
          },
          'c3',
        ),
        toolCall(
          'call_tool',
          {namespace: 'werk', tool: 'werk_mods', arguments: {action: 'reload'}},
          'c4',
        ),
        toolCall(
          'call_tool',
          {
            namespace: 'loop',
            tool: 'loop_mods',
            arguments: {action: 'list', id: 'dashboard'},
          },
          'c5',
        ),
        toolCall(
          'werk_mods',
          {action: 'rpc', id: 'dashboard', method: 'get_state'},
          'c6',
        ),
        finish('tool-calls'),
      ],
      [
        toolCall(
          'run_script',
          {
            title: 'Call werk_mods from run_script',
            code: `
              const state = await call('werk', 'werk_mods', {
                action: 'rpc',
                id: 'dashboard',
                method: 'get_state',
              });
              const listed = await werk.werk_mods({action: 'list', id: 'dashboard'});
              let reloadErr = null;
              try {
                await call('werk', 'werk_mods', {action: 'reload'});
              } catch (e) {
                reloadErr = e.message;
              }
              return {state, hasDashboard: String(listed).includes('dashboard'), reloadErr};
            `,
          },
          'c7',
        ),
        finish('tool-calls'),
      ],
      [...textChunks('t1', 'Briefing pushed.'), finish('stop')],
    ]);

    const botEvents: CoreEvent[] = [];
    let botAsked = false;
    const sandbox = new LocalSandbox({root: workspaceDir, isolation: 'none'});
    const botSession = new Session({
      model: botModel as never,
      sandbox,
      policy: 'read-only',
      loadTools: async () => botProvider,
      middleware: [botGate(ctx, () => ctx.bots.ofThread(bot.threadId))],
      onEvent: ev => botEvents.push(ev),
      askApproval: async () => {
        botAsked = true;

        return {approved: false};
      },
    });

    await botSession.handle({
      type: 'session.message',
      text: 'Run morning briefing',
    });

    assert.equal(botAsked, false);

    const firstPrompt = JSON.stringify(botModel.seenPrompts[0] ?? '');
    assert.match(firstPrompt, /werk_mods/);
    assert.match(
      firstPrompt,
      /listing installed mods and calling mod RPC methods/,
    );

    assert.match(firstPrompt, /Push briefings to dashboard via werk_mods/);

    const byId = new Map(
      botEvents
        .filter(
          (ev): ev is Extract<CoreEvent, {type: 'tool.finished'}> =>
            ev.type === 'tool.finished',
        )
        .map(ev => [ev.callId, ev]),
    );

    // c1: find_tools returns bot-scoped schema (list + rpc only)
    assert.equal(byId.get('c1')?.ok, true);
    assert.ok((byId.get('c1')?.output ?? '').includes('"enum":["list","rpc"]'));
    assert.doesNotMatch(byId.get('c1')?.output ?? '', /"reload"/);

    // c2 & c3: list and push_briefing RPC succeed under read-only
    assert.equal(byId.get('c2')?.ok, true);
    assert.match(byId.get('c2')?.output ?? '', /push_briefing/);
    assert.equal(byId.get('c3')?.ok, true);
    assert.deepEqual(JSON.parse(byId.get('c3')?.output ?? '{}'), {
      accepted: true,
      summary: 'Morning E2E',
    });

    // c4: reload rejected by bot schema
    assert.equal(byId.get('c4')?.ok, false);
    assert.match(
      byId.get('c4')?.output ?? '',
      /Invalid arguments for werk_mods/,
    );

    // c5: legacy loop_mods alias + filtered list summary
    assert.equal(byId.get('c5')?.ok, true);
    assert.equal(byId.get('c5')?.summary, 'dashboard: active');

    // c6: direct werk_mods call auto-repaired into call_tool
    assert.equal(byId.get('c6')?.ok, true);
    assert.deepEqual(JSON.parse(byId.get('c6')?.output ?? '{}'), {
      latest: {summary: 'Morning E2E'},
    });

    // c7: run_script calls werk_mods via call() and werk.werk_mods() under read-only
    assert.equal(byId.get('c7')?.ok, true);
    const scriptOut = JSON.parse(byId.get('c7')?.output ?? '{}');
    assert.deepEqual(scriptOut.result.state, {
      latest: {summary: 'Morning E2E'},
    });

    assert.equal(scriptOut.result.hasDashboard, true);
    assert.match(scriptOut.result.reloadErr ?? '', /Invalid arguments/);

    // Regular thread under 'ask' policy: rpc runs without prompt, reload asks approval
    const project = ctx.store.createWorkspace({
      name: 'TestProj',
      sources: [{kind: 'folder', path: workspaceDir}],
    });

    const thread = ctx.store.createThread(project.id, 'Regular thread');
    const regProvider = await sessionTools(ctx)(project.id, thread.id);
    const regModel = fakeModel([
      [
        toolCall(
          'call_tool',
          {
            namespace: 'werk',
            tool: 'werk_mods',
            arguments: {action: 'rpc', id: 'dashboard', method: 'get_state'},
          },
          'r1',
        ),
        toolCall(
          'call_tool',
          {
            namespace: 'werk',
            tool: 'werk_mods',
            arguments: {action: 'reload', id: 'dashboard'},
          },
          'r2',
        ),
        finish('tool-calls'),
      ],
      [...textChunks('rt1', 'Done.'), finish('stop')],
    ]);

    const regApprovals: unknown[] = [];
    const regEvents: CoreEvent[] = [];
    const regSession = new Session({
      model: regModel as never,
      sandbox,
      policy: 'ask',
      loadTools: async () => regProvider,
      middleware: [createAutoGate({resolveSmall: () => null})],
      onEvent: ev => regEvents.push(ev),
      askApproval: async req => {
        regApprovals.push(req);

        return {approved: true, action: req.action};
      },
    });

    await regSession.handle({
      type: 'session.message',
      text: 'Reload dashboard',
    });

    assert.equal(regApprovals.length, 1);
    assert.deepEqual(regApprovals[0], {
      decision: 'ask',
      action: {
        kind: 'mcp',
        server: 'werk',
        tool: 'werk_mods',
        input: {action: 'reload', id: 'dashboard'},
        summary: 'reload mod "dashboard"',
      },
    });

    // Actionable RPC diagnostics for disabled, missing, unknown method, thrown error, and paused
    const botTool = botProvider.deferred?.find(n => n.name === 'werk')?.tools
      .werk_mods;

    assert.ok(botTool);
    const runCtx = {} as Parameters<typeof botTool.run>[1];

    const errDisabled = await botTool.run(
      {action: 'rpc', id: 'disabled-mod', method: 'foo'},
      runCtx,
    );

    assert.equal(errDisabled.ok, false);
    assert.match(errDisabled.output, /is disabled/i);

    const errMissing = await botTool.run(
      {action: 'rpc', id: 'nope', method: 'foo'},
      runCtx,
    );

    assert.equal(errMissing.ok, false);
    assert.match(errMissing.output, /was not found/i);

    const errMethod = await botTool.run(
      {action: 'rpc', id: 'dashboard', method: 'nope'},
      runCtx,
    );

    assert.equal(errMethod.ok, false);
    assert.match(
      errMethod.output,
      /Available: get_state, push_briefing, throw_err/,
    );

    const errThrow = await botTool.run(
      {action: 'rpc', id: 'dashboard', method: 'throw_err'},
      runCtx,
    );

    assert.equal(errThrow.ok, false);
    assert.match(errThrow.output, /boom from mod/);

    await ctx.mods.setPaused(true);
    const errPaused = await botTool.run(
      {action: 'rpc', id: 'dashboard', method: 'get_state'},
      runCtx,
    );

    assert.equal(errPaused.ok, false);
    assert.match(errPaused.output, /currently paused/i);
    await ctx.mods.setPaused(false);
  } finally {
    await host.dispose();
  }
});

/** Starts one mod whose `onStart(ctx)` runs `body`. */
async function startUiMod(body: string, extra: Partial<ModManagerDeps> = {}) {
  const h = await createHarness([], extra);
  const dir = join(h.userDir, 'probe');
  mkdirSync(dir, {recursive: true});

  writeFileSync(
    join(dir, 'mod.json'),
    JSON.stringify({
      id: 'probe',
      name: 'Probe',
      description: 'Misbehaves on purpose.',
      host: 'host.mjs',
      permissions: ['ui.slots'],
    }),
  );

  writeFileSync(
    join(dir, 'host.mjs'),
    `export default {onStart(ctx) {${body}}};`,
  );

  await h.manager.start();
  assert.equal(h.manager.view().mods[0]!.enabled, true);

  return {...h, mod: () => h.manager.view().mods[0]!};
}

test('drops only the UI items that cannot be shown, and shortens long text', async () => {
  const h = await startUiMod(`
    const pill = {slot: 'windowbar', label: 'ok'};
    ctx.ui.setStatusPill('object', {...pill, label: {oops: 1}});
    ctx.ui.setStatusPill('function', {...pill, label: () => 'x'});
    ctx.ui.setStatusPill('payload', {...pill, rpcMethod: 'm', rpcPayload: {fn() {}}});
    ctx.ui.setStatusPill('slot', {...pill, slot: 'nowhere'});
    ctx.ui.setStatusPill('long', {...pill, label: 'x'.repeat(100000), detail: {a: 1}, tone: 'pink'});
    ctx.ui.setStatusPill('replaced', pill);
    ctx.ui.setStatusPill('replaced', {...pill, label: null});
    ctx.ui.setThreadBadge('t1', {label: ['no']});
    ctx.ui.setThreadBadge('t1', undefined);
    ctx.ui.registerPanel(null);
    ctx.ui.registerCommand({id: 'no-run', title: 'No run'});
    ctx.ui.registerPanel({id: 'p', title: 'Panel', order: NaN, badge: {}, render: () => ({})});
  `);

  const ui = h.manager.uiSnapshot();
  assert.doesNotThrow(() => structuredClone(ui));
  assert.deepEqual(
    ui.statusPills.map(p => p.id),
    ['long'],
  );

  assert.equal(ui.statusPills[0]!.label.length, 40);
  assert.equal(ui.statusPills[0]!.detail, undefined);
  assert.equal(ui.statusPills[0]!.tone, 'neutral');
  assert.deepEqual(ui.threadBadges, []);
  assert.deepEqual(ui.commands, []);
  assert.equal(ui.panels.length, 1);
  assert.equal(ui.panels[0]!.badge, undefined);
  assert.equal(ui.panels[0]!.order, undefined);

  // Still on, and the author can see what was left out.
  assert.equal(h.mod().status, 'active');
  assert.equal(h.mod().errorCount, 0);
  assert.match(h.mod().error ?? '', /Couldn't show status pill "object"/);
  await h.manager.stop();
});

test('keeps panels out of bot chats unless the mod asks for them', async () => {
  const h = await startUiMod(`
    const panel = {title: 'P', render: () => ({})};
    ctx.ui.registerPanel({...panel, id: 'default'});
    ctx.ui.registerPanel({...panel, id: 'both', surfaces: ['bot', 'thread', 'bot']});
    ctx.ui.registerPanel({...panel, id: 'bot', surfaces: ['bot', 'nowhere']});
    ctx.ui.registerPanel({...panel, id: 'wrong', surfaces: [{}, 'nowhere']});
    ctx.ui.registerPanel({...panel, id: 'empty', surfaces: []});
  `);

  assert.deepEqual(
    Object.fromEntries(
      h.manager.uiSnapshot().panels.map(p => [p.id, p.surfaces]),
    ),
    {
      default: ['thread'],
      both: ['thread', 'bot'],
      bot: ['bot'],
      wrong: ['thread'],
      empty: ['thread'],
    },
  );

  await h.manager.stop();
});

test('caps how much UI one mod can add, while updates to what it has still work', async () => {
  const h = await startUiMod(`
    for (let i = 0; i < 100; i++) {
      ctx.ui.setStatusPill('p' + i, {slot: 'composer', label: 'n' + i});
      ctx.ui.setThreadBadge('t1', {id: 'b' + i, label: 'n' + i});
      ctx.ui.registerCommand({id: 'c' + i, title: 'n' + i, run() {}});
    }
    ctx.ui.setStatusPill('p0', {slot: 'composer', label: 'updated'});
  `);

  const ui = h.manager.uiSnapshot();
  assert.equal(ui.statusPills.length, 3);
  assert.equal(ui.statusPills.find(p => p.id === 'p0')?.label, 'updated');
  assert.equal(ui.threadBadges.length, 3);
  assert.equal(ui.commands.length, 50);
  await h.manager.stop();
});

test('stops waiting for a mod that never answers, and does not turn it off for a slow action', async () => {
  const h = await startUiMod(
    `
    const never = () => new Promise(() => {});
    ctx.ui.registerPanel({id: 'p', title: 'P', render: never});
    ctx.ui.registerCommand({id: 'c', title: 'C', run: never});
    ctx.rpc.handle('r', never);
  `,
    {timeouts: {renderMs: 20, actionMs: 20}},
  );

  for (let i = 0; i < 4; i++) {
    await assert.rejects(
      h.manager.runUiAction({modId: 'probe', kind: 'command', itemId: 'c'}),
      /Probe didn't answer .* may still be running/,
    );

    await assert.rejects(
      h.manager.callRpc('probe', 'r', null),
      /may still be running/,
    );
  }

  assert.equal(h.mod().status, 'active');
  assert.equal(h.mod().errorCount, 0);

  for (let i = 0; i < 3; i++) {
    await assert.rejects(
      h.manager.renderUi({modId: 'probe', kind: 'panel', slotId: 'p'}),
      /Probe didn't answer/,
    );
  }

  assert.equal(h.mod().status, 'error');
  await h.manager.stop();
});

test('only failures in a row of the same thing turn a mod off', async () => {
  const h = await startUiMod(`
    let down = true;
    ctx.rpc.handle('set', value => { down = value; });
    ctx.rpc.handle('ok', () => 1);
    ctx.rpc.handle('sometimes', () => { if (down) throw new Error('offline'); });
  `);

  const fail = () =>
    assert.rejects(h.manager.callRpc('probe', 'sometimes', null), /offline/);

  for (let i = 0; i < 3; i++) {
    await h.manager.callRpc('probe', 'set', true);
    await fail();
    await fail();
    assert.equal(h.mod().errorCount, 2);
    await h.manager.callRpc('probe', 'set', false);
    await h.manager.callRpc('probe', 'sometimes', null);
    assert.equal(h.mod().status, 'active');
    assert.equal(h.mod().errorCount, 0);
    assert.equal(h.mod().error, undefined);
  }

  // Something else working in between doesn't hide a part that is always broken.
  await h.manager.callRpc('probe', 'set', true);

  for (let i = 0; i < 3; i++) {
    await h.manager.callRpc('probe', 'ok', null);
    await fail();
  }

  assert.equal(h.mod().status, 'error');
  assert.match(h.mod().error ?? '', /3 errors in a row: offline/);
  await h.manager.stop();
});

test('a failure from before a reload does not count against the reloaded mod', async () => {
  const h = await startUiMod(`
    ctx.rpc.handle('late', () => new Promise((_, reject) => setTimeout(() => reject(new Error('late')), 30)));
  `);

  const late = [1, 2, 3].map(() =>
    assert.rejects(
      h.manager.callRpc('probe', 'late', null),
      /Probe stopped before this finished/,
    ),
  );

  await h.manager.setEnabled('probe', false);
  await h.manager.setEnabled('probe', true);
  await Promise.all(late);
  // Past when the old mod's own failures come in.
  await new Promise(r => setTimeout(r, 60));
  assert.equal(h.mod().status, 'active');
  assert.equal(h.mod().errorCount, 0);
  await h.manager.stop();
});

test('a flood of updates reaches the window as a few, ending with the latest', async () => {
  let pushes = 0;
  let read = () => '';
  let last = '';

  const h = await startUiMod(
    `
    ctx.rpc.handle('flood', () => {
      for (let i = 0; i < 1000; i++) ctx.ui.setStatusPill('p', {slot: 'composer', label: 'n' + i});
    });
  `,
    {
      uiChanged: () => {
        pushes += 1;
        last = read();
      },
    },
  );

  read = () => h.manager.uiSnapshot().statusPills[0]?.label ?? '';
  await new Promise(r => setTimeout(r, 250));
  pushes = 0;
  await h.manager.callRpc('probe', 'flood', null);
  await new Promise(r => setTimeout(r, 250));
  assert.ok(pushes <= 2, `${pushes} pushes`);
  assert.equal(last, 'n999');
  await h.manager.stop();
});

test('panels draw again after a reload, not after a failure', async () => {
  const h = await startUiMod(`
    ctx.ui.registerPanel({id: 'p', title: 'P', render() { throw new Error('offline'); }});
  `);

  const version = () => h.manager.uiSnapshot().panels[0]!.version;
  const first = version();

  await assert.rejects(
    h.manager.renderUi({modId: 'probe', kind: 'panel', slotId: 'p'}),
  );

  assert.equal(version(), first);
  await h.manager.refresh();
  assert.notEqual(version(), first);
  await h.manager.stop();
});

test('drops live events whose data cannot reach the window', async () => {
  const events: unknown[] = [];

  const h = await startUiMod(
    `
    ctx.rpc.handle('go', () => { ctx.emit('bad', {fn() {}}); ctx.emit('good', {n: 1}); });
  `,
    {emitEvent: payload => events.push(payload.event)},
  );

  await h.manager.callRpc('probe', 'go', null);
  assert.deepEqual(events, ['good']);
  assert.match(h.mod().error ?? '', /event "bad"/);
  await h.manager.stop();
});

test('sets, updates and clears composer banners, leaving out ones that cannot be shown', async () => {
  const h = await startUiMod(`
    const action = {label: 'Roll back', rpcMethod: 'rollback', rpcPayload: {env: 'staging'}};
    ctx.ui.setComposerBanner('down', {text: 'Staging is down', tone: 'bad', threadId: 't1', action});
    ctx.ui.setComposerBanner('plain', {text: 'x'.repeat(100000), tone: 'pink', detail: {}});
    ctx.ui.setComposerBanner('cleared', {text: 'Gone'});
    ctx.ui.setComposerBanner('cleared', null);
    ctx.ui.setComposerBanner('no-text', {text: {oops: 1}});
    ctx.ui.setComposerBanner('bad-thread', {text: 'hi', threadId: 7});
    ctx.ui.setComposerBanner('bad-action', {text: 'hi', action: {label: 'Go'}});
    ctx.ui.setComposerBanner('bad-payload', {text: 'hi', action: {...action, rpcPayload: {fn() {}}}});
    ctx.ui.setComposerBanner('missing');
    ctx.rpc.handle('fill', () => {
      for (let i = 0; i < 100; i++) ctx.ui.setComposerBanner('b' + i, {text: 'n' + i});
    });
  `);

  const banners = () => h.manager.uiSnapshot().composerBanners;
  assert.doesNotThrow(() => structuredClone(banners()));
  assert.deepEqual(
    banners().map(b => b.id),
    ['down', 'plain'],
  );

  const [down, plain] = banners();
  assert.equal(down!.modName, 'Probe');
  assert.equal(down!.threadId, 't1');
  assert.deepEqual(down!.action, {
    label: 'Roll back',
    rpcMethod: 'rollback',
    rpcPayload: {env: 'staging'},
  });

  assert.equal(plain!.text.length, 80);
  assert.equal(plain!.tone, 'neutral');
  assert.equal(plain!.detail, undefined);
  assert.equal(h.mod().status, 'active');
  assert.match(h.mod().error ?? '', /Couldn't show composer banner "no-text"/);

  await h.manager.callRpc('probe', 'fill', null);
  assert.equal(banners().length, 20);

  await h.manager.setEnabled('probe', false);
  assert.deepEqual(banners(), []);
  await h.manager.stop();
});

test('adds items to the workspace and Source Control menus and runs the one that was picked', async () => {
  const h = await startUiMod(`
    ctx.ui.registerWorkspaceMenu({id: 'same', label: 'Workspace', icon: 'rocket', run: c => ['workspace', c]});
    ctx.ui.registerThreadMenu({id: 'same', label: 'Thread', run: c => ['thread', c]});
    ctx.ui.registerSourceControlMenu({id: 'same', label: 'Source', run: c => ['source', c]});
    ctx.ui.registerWorkspaceMenu({id: 'bad', label: {oops: 1}, run() {}});
    ctx.ui.registerWorkspaceMenu({id: 'no-run', label: 'No run'});
    ctx.ui.setStatusPill('bots', {slot: 'bots', label: 'On call'});
  `);

  const ui = h.manager.uiSnapshot();
  assert.deepEqual(
    ui.workspaceMenus.map(m => m.label),
    ['Workspace'],
  );

  assert.equal(ui.statusPills[0]?.slot, 'bots');

  assert.deepEqual(
    ui.sourceControlMenus.map(m => m.label),
    ['Source'],
  );

  const context = {workspaceId: 'p1'};
  const normalizedContext = {projectId: 'p1', workspaceId: 'p1'};
  assert.deepEqual(
    await h.manager.runUiAction({
      modId: 'probe',
      kind: 'source-control-menu',
      itemId: 'same',
      context,
    }),
    ['source', normalizedContext],
  );

  assert.deepEqual(
    await h.manager.runUiAction({
      modId: 'probe',
      kind: 'workspace-menu',
      itemId: 'same',
      context,
    }),
    ['workspace', normalizedContext],
  );

  await h.manager.setEnabled('probe', false);
  assert.deepEqual(h.manager.uiSnapshot().workspaceMenus, []);
  assert.deepEqual(h.manager.uiSnapshot().sourceControlMenus, []);
  await h.manager.stop();
});

test('ends what a mod is still doing when it is turned off, without counting it as a failure', async () => {
  const h = await startUiMod(`
    ctx.ui.registerWorkspaceMenu({id: 'hang', label: 'Hang', run: () => new Promise(() => {})});
  `);

  const action = h.manager.runUiAction({
    modId: 'probe',
    kind: 'workspace-menu',
    itemId: 'hang',
  });

  const ended = assert.rejects(action, /Probe stopped before this finished/);
  await h.manager.setEnabled('probe', false);
  await ended;
  assert.equal(h.mod().status, 'disabled');
  assert.equal(h.mod().error ?? null, null);
  await h.manager.stop();
});

test('keeps the order of what mods show when one restarts', async () => {
  const h = await startUiMod(`
    ctx.ui.setStatusPill('p', {slot: 'bots', label: 'Probe'});
  `);

  const dir = join(h.userDir, 'another');
  mkdirSync(dir, {recursive: true});
  writeFileSync(
    join(dir, 'mod.json'),
    JSON.stringify({
      id: 'another',
      name: 'Another',
      description: 'Shows a pill.',
      host: 'host.mjs',
      permissions: ['ui.slots'],
    }),
  );

  writeFileSync(
    join(dir, 'host.mjs'),
    `export default {onStart(ctx) {ctx.ui.setStatusPill('p', {slot: 'bots', label: 'Another'});}};`,
  );

  await h.manager.refresh();
  await h.manager.setEnabled('another', true);
  const labels = () => h.manager.uiSnapshot().statusPills.map(p => p.label);
  assert.deepEqual(labels(), ['Another', 'Probe']);

  await h.manager.setEnabled('another', false);
  await h.manager.setEnabled('another', true);
  assert.deepEqual(labels(), ['Another', 'Probe']);
  await h.manager.stop();
});

test('ctx.mcp enforces mcp.read, server/tool allowlists, filters read-only tools, notifies onChange, and aborts on stop', async () => {
  const calls: Array<{
    server: string;
    tool: string;
    args: Record<string, unknown>;
  }> = [];

  let abortedInFlight = false;
  let releaseSlow: (() => void) | undefined;

  const h = await createHarness([], {
    mcp: {
      server: name => {
        if (name === 'google-calendar') {
          return {
            name,
            state: 'connected',
            signedIn: true,
            tools: [
              {name: 'list_events', description: 'List events', readOnly: true},
              {name: 'get_event', description: 'Get event', readOnly: true},
              {
                name: 'create_event',
                description: 'Create event',
                readOnly: false,
              },
            ],
          };
        }

        if (name === 'hibob') {
          return {
            name,
            state: 'needs-auth',
            signedIn: false,
            tools: [],
          };
        }

        return {
          name,
          state: 'not-configured',
          signedIn: false,
          tools: [],
        };
      },
      call: async (server, tool, args, signal) => {
        calls.push({server, tool, args});

        if (tool === 'slow_read') {
          return await new Promise(resolve => {
            signal?.addEventListener('abort', () => {
              abortedInFlight = true;
              resolve({ok: false, text: '', error: 'aborted'});
            });

            releaseSlow = () => resolve({ok: true, text: 'done'});
          });
        }

        if (server === 'hibob') {
          return {ok: false, text: '', needsAuth: true, error: 'Needs sign-in'};
        }

        return {
          ok: true,
          text: JSON.stringify({events: ['Standup']}),
          structuredContent: {events: ['Standup']},
        };
      },
    },
  });

  // Mod without mcp.read permission
  const noPermDir = join(h.userDir, 'no-mcp');
  mkdirSync(noPermDir, {recursive: true});
  writeFileSync(
    join(noPermDir, 'mod.json'),
    JSON.stringify({
      id: 'no-mcp',
      name: 'No MCP',
      description: 'Missing mcp.read',
      host: 'host.mjs',
      permissions: [],
      mcp: {'google-calendar': ['list_events']},
    }),
  );

  writeFileSync(
    join(noPermDir, 'host.mjs'),
    `export default {
      onStart(ctx) {
        ctx.rpc.handle('servers', () => ctx.mcp.servers());
        ctx.rpc.handle('call', () => ctx.mcp.call('google-calendar', 'list_events'));
      },
    };`,
  );

  // Mod with granular mcp.read permissions
  const dashDir = join(h.userDir, 'dashboard');
  mkdirSync(dashDir, {recursive: true});
  writeFileSync(
    join(dashDir, 'mod.json'),
    JSON.stringify({
      id: 'dashboard',
      name: 'Personal Dashboard',
      description: 'Reads calendar and leave.',
      host: 'host.mjs',
      permissions: ['mcp.read'],
      mcp: {
        'google-calendar': ['list_events', 'slow_read'],
        hibob: ['*'],
        todoist: ['list_tasks'],
      },
    }),
  );

  writeFileSync(
    join(dashDir, 'host.mjs'),
    `export default {
      onStart(ctx) {
        let changeCount = 0;
        const off = ctx.mcp.onChange(() => { changeCount++; });
        ctx.rpc.handle('servers', () => ctx.mcp.servers());
        ctx.rpc.handle('status', s => ctx.mcp.status(s));
        ctx.rpc.handle('call', p => ctx.mcp.call(p.server, p.tool, p.args));
        ctx.rpc.handle('changes', () => changeCount);
        ctx.rpc.handle('unsub', () => { off(); return true; });
      },
    };`,
  );

  await h.manager.start();

  // Permission enforcement
  await assert.rejects(
    () => h.manager.callRpc('no-mcp', 'servers', undefined),
    /requires the "mcp.read" permission/,
  );

  await assert.rejects(
    () => h.manager.callRpc('no-mcp', 'call', undefined),
    /requires the "mcp.read" permission/,
  );

  // ModView exposes declared mcp map
  const dashView = h.manager.view().mods.find(m => m.id === 'dashboard');
  assert.deepEqual(dashView?.mcp, {
    'google-calendar': ['list_events', 'slow_read'],
    hibob: ['*'],
    todoist: ['list_tasks'],
  });

  // servers() only returns declared servers and filters tools to allowed + readOnly
  const servers = (await h.manager.callRpc(
    'dashboard',
    'servers',
    undefined,
  )) as Array<{
    name: string;
    state: string;
    signedIn: boolean;
    tools: Array<{name: string; readOnly: boolean}>;
  }>;

  assert.deepEqual(
    servers.map(s => ({
      name: s.name,
      state: s.state,
      signedIn: s.signedIn,
      tools: s.tools.map(t => t.name),
    })),
    [
      {
        name: 'google-calendar',
        state: 'connected',
        signedIn: true,
        tools: ['list_events'],
      },
      {name: 'hibob', state: 'needs-auth', signedIn: false, tools: []},
      {name: 'todoist', state: 'not-configured', signedIn: false, tools: []},
    ],
  );

  // Undeclared server or tool is rejected
  await assert.rejects(
    () => h.manager.callRpc('dashboard', 'status', 'slack'),
    /must declare "slack" in mod.json "mcp"/,
  );

  await assert.rejects(
    () =>
      h.manager.callRpc('dashboard', 'call', {
        server: 'google-calendar',
        tool: 'get_event',
      }),
    /must declare "google-calendar\/get_event" in mod\.json "mcp"/,
  );

  await assert.rejects(
    () =>
      h.manager.callRpc('dashboard', 'call', {
        server: 'google-calendar',
        tool: 'create_event',
      }),
    /must declare "google-calendar\/create_event" in mod\.json "mcp"/,
  );

  // Allowed call succeeds and forwards args
  const res = await h.manager.callRpc('dashboard', 'call', {
    server: 'google-calendar',
    tool: 'list_events',
    args: {calendarId: 'primary'},
  });

  assert.deepEqual(res, {
    ok: true,
    text: JSON.stringify({events: ['Standup']}),
    structuredContent: {events: ['Standup']},
  });

  assert.deepEqual(calls[0], {
    server: 'google-calendar',
    tool: 'list_events',
    args: {calendarId: 'primary'},
  });

  // Wildcard server passes through and returns needsAuth cleanly
  const hibobRes = await h.manager.callRpc('dashboard', 'call', {
    server: 'hibob',
    tool: 'timeoff_getOutOfOffice',
  });

  assert.deepEqual(hibobRes, {
    ok: false,
    text: '',
    needsAuth: true,
    error: 'Needs sign-in',
  });

  // onChange fires on manager.onMcpChanged() and respects unsubscribe
  h.manager.onMcpChanged();
  assert.equal(await h.manager.callRpc('dashboard', 'changes', undefined), 1);
  await h.manager.callRpc('dashboard', 'unsub', undefined);
  h.manager.onMcpChanged();
  assert.equal(await h.manager.callRpc('dashboard', 'changes', undefined), 1);

  // Stopping the mod aborts in-flight MCP calls
  const slowPromise = h.manager
    .callRpc('dashboard', 'call', {
      server: 'google-calendar',
      tool: 'slow_read',
    })
    .catch(() => 'stopped');

  await new Promise(r => setTimeout(r, 10));
  await h.manager.stop();
  await slowPromise;
  releaseSlow?.();
  assert.equal(abortedInFlight, true);
});

test('workspace mod declaring mcp requires approval and re-review when mcp tools change', async () => {
  const wsRoot = makeTempDir();
  const h = await createHarness([
    {workspaceId: 'ws-1', workspaceName: 'Demo', dir: wsRoot},
  ]);

  const modDir = join(wsRoot, '.n8n-werk', 'mods', 'ws-dash');
  mkdirSync(modDir, {recursive: true});
  const writeManifest = (tools: string[]) =>
    writeFileSync(
      join(modDir, 'mod.json'),
      JSON.stringify({
        id: 'ws-dash',
        name: 'Workspace Dashboard',
        description: 'Reads MCP',
        host: 'host.mjs',
        permissions: ['mcp.read'],
        mcp: {'google-calendar': tools},
      }),
    );

  writeManifest(['list_events']);
  writeFileSync(join(modDir, 'host.mjs'), 'export default {onStart() {}};');

  await h.manager.start();
  const get = () => h.manager.view().mods.find(m => m.id === 'ws-dash')!;
  assert.equal(get().status, 'needs-review');
  assert.deepEqual(get().mcp, {'google-calendar': ['list_events']});

  await h.manager.approve('ws-dash');
  assert.equal(get().status, 'active');

  // Adding a new MCP tool in mod.json invalidates approval and requires re-review
  writeManifest(['list_events', 'list_calendars']);
  await h.manager.refresh();
  assert.equal(get().status, 'needs-review');

  await h.manager.stop();
});

test('declarative mod settings: defaults, validation, persistence, reset, and live onChange without restart', async () => {
  const h = await createHarness();
  const modDir = join(h.userDir, 'configurable');
  mkdirSync(modDir, {recursive: true});

  writeFileSync(
    join(modDir, 'mod.json'),
    JSON.stringify({
      id: 'configurable',
      name: 'Configurable',
      description: 'Tests declarative settings',
      host: 'host.mjs',
      settings: [
        {
          key: 'team',
          type: 'string',
          label: 'Team',
          default: 'core',
        },
        {
          key: 'pollSeconds',
          type: 'number',
          label: 'Poll interval',
          default: 30,
          min: 5,
          max: 300,
        },
        {
          key: 'verbose',
          type: 'boolean',
          label: 'Verbose',
          default: false,
        },
        {
          key: 'mode',
          type: 'select',
          label: 'Mode',
          options: [
            {value: 'fast', label: 'Fast'},
            {value: 'thorough', label: 'Thorough'},
          ],
          default: 'fast',
        },
      ],
    }),
  );

  writeFileSync(
    join(modDir, 'host.mjs'),
    `
    let starts = 0;
    const changeEvents = [];
    export default {
      onStart(ctx) {
        starts += 1;
        ctx.settings.onChange(changed => {
          changeEvents.push(changed);
        });
        ctx.rpc.handle('snapshot', () => ({
          starts,
          team: ctx.settings.get('team'),
          pollSeconds: ctx.settings.get('pollSeconds'),
          verbose: ctx.settings.get('verbose'),
          mode: ctx.settings.get('mode'),
          unknown: ctx.settings.get('doesNotExist'),
          all: ctx.settings.all(),
          changeEvents,
        }));
      },
    };
    `,
  );

  await h.manager.start();

  // Defaults resolved in ModView and ctx.settings
  const initialView = h.manager.view().mods.find(m => m.id === 'configurable')!;
  assert.equal(initialView.settings.length, 4);
  assert.deepEqual(
    initialView.settings.map(s => ({
      key: s.key,
      value: s.value,
      isSet: s.isSet,
    })),
    [
      {key: 'team', value: 'core', isSet: false},
      {key: 'pollSeconds', value: 30, isSet: false},
      {key: 'verbose', value: false, isSet: false},
      {key: 'mode', value: 'fast', isSet: false},
    ],
  );

  const snap1 = (await h.manager.callRpc(
    'configurable',
    'snapshot',
    undefined,
  )) as Record<string, unknown>;

  assert.equal(snap1.starts, 1);
  assert.equal(snap1.team, 'core');
  assert.equal(snap1.pollSeconds, 30);
  assert.equal(snap1.verbose, false);
  assert.equal(snap1.mode, 'fast');
  assert.equal(snap1.unknown, undefined);

  // Saving valid settings fires onChange WITHOUT restarting the mod
  h.manager.setSettings('configurable', {
    team: 'platform',
    pollSeconds: 60,
    verbose: true,
    mode: 'thorough',
  });

  const snap2 = (await h.manager.callRpc(
    'configurable',
    'snapshot',
    undefined,
  )) as Record<string, unknown>;

  assert.equal(snap2.starts, 1);
  assert.equal(snap2.team, 'platform');
  assert.equal(snap2.pollSeconds, 60);
  assert.equal(snap2.verbose, true);
  assert.equal(snap2.mode, 'thorough');
  assert.deepEqual(snap2.changeEvents, [
    {team: 'platform', pollSeconds: 60, verbose: true, mode: 'thorough'},
  ]);

  // Resetting a key with null restores manifest default and clears isSet
  h.manager.setSettings('configurable', {team: null});
  const afterReset = h.manager.view().mods.find(m => m.id === 'configurable')!;
  const teamSetting = afterReset.settings.find(s => s.key === 'team')!;
  assert.equal(teamSetting.value, 'core');
  assert.equal(teamSetting.isSet, false);

  // Validation rejects unknown keys, out-of-range numbers, wrong types, and invalid options
  assert.throws(
    () => h.manager.setSettings('configurable', {nope: 'x'}),
    /has no setting/,
  );

  assert.throws(
    () => h.manager.setSettings('configurable', {pollSeconds: 2}),
    /at least 5/,
  );

  assert.throws(
    () => h.manager.setSettings('configurable', {pollSeconds: 999}),
    /at most 300/,
  );

  assert.throws(
    () => h.manager.setSettings('configurable', {verbose: 'yes' as never}),
    /boolean/,
  );

  assert.throws(
    () => h.manager.setSettings('configurable', {mode: 'turbo'}),
    /invalid option/,
  );

  await h.manager.stop();
});

test('agent tools and extendThreadPrompt: permissions, catalog namespace, approvals, execution, and error isolation', async () => {
  const h = await createHarness();
  let toolChangeCount = 0;
  const offTools = h.manager.onToolsChanged(() => {
    toolChangeCount += 1;
  });

  // Mod without permissions cannot register tools or thread prompts
  const blockedDir = join(h.userDir, 'no-tool-perm');
  mkdirSync(blockedDir, {recursive: true});
  writeFileSync(
    join(blockedDir, 'mod.json'),
    JSON.stringify({
      id: 'no-tool-perm',
      name: 'No Tool Perm',
      description: 'Missing permissions',
      host: 'host.mjs',
      permissions: [],
    }),
  );

  writeFileSync(
    join(blockedDir, 'host.mjs'),
    `
    export default {
      onStart(ctx) {
        ctx.rpc.handle('tryTool', () => {
          try { ctx.tools.register({name: 'x', description: 'x', run: () => 'ok'}); return 'allowed'; }
          catch (e) { return e.message; }
        });
        ctx.rpc.handle('tryPrompt', () => {
          try { ctx.extendThreadPrompt(() => 'hi'); return 'allowed'; }
          catch (e) { return e.message; }
        });
      },
    };
    `,
  );

  // Mod with agent.tools and threads.prompt
  const toolDir = join(h.userDir, 'release-helper');
  mkdirSync(toolDir, {recursive: true});
  writeFileSync(
    join(toolDir, 'mod.json'),
    JSON.stringify({
      id: 'release-helper',
      name: 'Release Helper',
      description: 'Inspects and tags local releases',
      host: 'host.mjs',
      permissions: ['agent.tools', 'threads.prompt'],
    }),
  );

  writeFileSync(
    join(toolDir, 'host.mjs'),
    `
    export default {
      onStart(ctx) {
        ctx.extendThreadPrompt(tctx => {
          return 'Active branch: ' + (tctx.branch ?? 'main') + ' (project ' + tctx.workspaceId + ')';
        });
        ctx.tools.register({
          name: 'current_version',
          description: 'Returns the current release version.',
          inputSchema: {
            type: 'object',
            properties: {prefix: {type: 'string'}},
          },
          readOnly: true,
          run(input, rctx) {
            return {
              version: (input.prefix ?? 'v') + '2.4.0',
              threadId: rctx.threadId,
              isBot: rctx.isBot,
            };
          },
        });
        ctx.tools.register({
          name: 'bump_version',
          description: 'Bumps the version number.',
          inputSchema: {
            type: 'object',
            properties: {version: {type: 'string'}},
            required: ['version'],
          },
          readOnly: false,
          run(input) {
            return 'Bumped to ' + input.version;
          },
        });
      },
    };
    `,
  );

  await h.manager.start();
  assert.ok(toolChangeCount >= 1);

  assert.match(
    String(await h.manager.callRpc('no-tool-perm', 'tryTool', undefined)),
    /requires the "agent\.tools" permission/,
  );

  assert.match(
    String(await h.manager.callRpc('no-tool-perm', 'tryPrompt', undefined)),
    /requires the "threads\.prompt" permission/,
  );

  // ModView exposes registered tool names
  const modView = h.manager.view().mods.find(m => m.id === 'release-helper')!;
  assert.deepEqual(modView.tools, ['bump_version', 'current_version']);

  // Thread prompt additions
  const promptSections = h.manager.threadPromptAdditions({
    threadId: 't-1',
    workspaceId: 'p-1',
    branch: 'feat/mods',
    workspaceDirs: [],
    isBot: false,
  });

  assert.equal(promptSections.length, 1);
  assert.match(promptSections[0]!, /\[Release Helper\]/);
  assert.match(promptSections[0]!, /Active branch: feat\/mods/);

  // Tool namespace & execution
  const namespaces = h.manager.toolNamespaces({
    threadId: 't-1',
    workspaceId: 'p-1',
    isBot: false,
  });

  const ns = namespaces.find(n => n.name === 'mod:release-helper')!;
  assert.ok(ns);
  assert.ok(ns.tools.current_version);
  assert.ok(ns.tools.bump_version);
  assert.equal(ns.tools.current_version.policy?.readOnly, true);
  assert.equal(ns.tools.bump_version.policy?.readOnly, false);

  const policyCtx = {
    policy: 'ask' as const,
    workspace: {} as never,
    signal: new AbortController().signal,
  };

  // Read-only and yolo paths return an explicit allow decision with action so saved deny rules still apply
  const readAllow = await ns.tools.current_version.policy?.approval?.(
    {},
    policyCtx,
  );

  assert.equal(readAllow?.decision, 'allow');
  assert.equal(readAllow?.readOnly, true);
  assert.equal(readAllow?.action.kind, 'mcp');

  const askGate = await ns.tools.bump_version.policy?.approval?.(
    {version: '2.5.0'},
    policyCtx,
  );

  assert.equal(askGate?.decision, 'ask');
  const roGate = await ns.tools.bump_version.policy?.approval?.(
    {version: '2.5.0'},
    {...policyCtx, policy: 'read-only'},
  );

  assert.equal(roGate?.decision, 'deny');
  const yoloAllow = await ns.tools.bump_version.policy?.approval?.(
    {version: '2.5.0'},
    {...policyCtx, policy: 'yolo'},
  );

  assert.equal(yoloAllow?.decision, 'allow');
  assert.equal(yoloAllow?.action.kind, 'mcp');

  const runCtx = {
    sandbox: {} as never,
    signal: new AbortController().signal,
    onOutput: () => {},
  };

  const roRes = await ns.tools.current_version.run({prefix: 'rel-'}, runCtx);
  assert.equal(roRes.ok, true);
  assert.match(roRes.output, /"version": "rel-2\.4\.0"/);
  assert.match(roRes.output, /"threadId": "t-1"/);

  const mutRes = await ns.tools.bump_version.run({version: '2.5.0'}, runCtx);
  assert.equal(mutRes.ok, true);
  assert.equal(mutRes.output, 'Bumped to 2.5.0');

  offTools();
  await h.manager.stop();
});

test('ctx.ui navigation, notifications, and interactive prompts (confirm, pick, prompt)', async () => {
  const effects: unknown[] = [];
  const prompts: Array<{requestId: string; kind: string; title: string}> = [];

  const h = await createHarness([], {
    hasThread: id => id === 'thread-existing',
    uiEffect: effect => {
      effects.push(effect);
    },
    promptRequest: req => {
      prompts.push({
        requestId: req.requestId,
        kind: req.kind,
        title: req.title,
      });
    },
    timeouts: {actionMs: 120},
  });

  const modDir = join(h.userDir, 'navigator');
  mkdirSync(modDir, {recursive: true});
  writeFileSync(
    join(modDir, 'mod.json'),
    JSON.stringify({
      id: 'navigator',
      name: 'Navigator',
      description: 'Tests UI effects and interactive prompts',
      host: 'host.mjs',
      permissions: ['ui.slots'],
    }),
  );

  writeFileSync(
    join(modDir, 'host.mjs'),
    `
    export default {
      onStart(ctx) {
        ctx.ui.registerPanel({
          id: 'overview',
          title: 'Overview',
          render: () => ({title: 'Overview', spec: {root: 't', elements: {t: {type: 'Text', props: {text: 'ok'}}}}}),
        });
        ctx.ui.registerRailPage({
          id: 'board',
          title: 'Board',
          render: () => ({title: 'Board', spec: {root: 't', elements: {t: {type: 'Text', props: {text: 'ok'}}}}}),
        });

        // notify works outside an active user action (e.g. during onStart)
        ctx.ui.notify({
          id: 'boot',
          title: 'Navigator ready',
          detail: 'All systems nominal',
          tone: 'done',
          action: {label: 'Open', rpcMethod: 'openOverview'},
        });

        ctx.rpc.handle('openOverview', async () => {
          await ctx.ui.openPanel('overview');
          await ctx.ui.openRailPage('board');
          await ctx.ui.openThread('thread-existing');
          await ctx.ui.openFile('src/index.ts', {line: 42});
          return 'navigated';
        });

        ctx.rpc.handle('openMissingThread', async () => {
          await ctx.ui.openThread('thread-missing');
        });

        ctx.rpc.handle('askAll', async () => {
          const ok = await ctx.ui.confirm({
            title: 'Deploy now?',
            message: 'Targets staging',
            confirmLabel: 'Deploy',
          });
          const env = await ctx.ui.pick({
            title: 'Pick environment',
            options: [
              {value: 'staging', label: 'Staging'},
              {value: 'prod', label: 'Production'},
            ],
          });
          const note = await ctx.ui.prompt({
            title: 'Release note',
            defaultValue: 'hotfix',
          });
          return {ok, env, note};
        });
      },
    };
    `,
  );

  await h.manager.start();

  // Notification emitted during onStart
  assert.equal(effects.length, 1);
  assert.deepEqual(effects[0], {
    kind: 'notify',
    modId: 'navigator',
    modName: 'Navigator',
    id: 'boot',
    title: 'Navigator ready',
    detail: 'All systems nominal',
    tone: 'done',
    action: {label: 'Open', rpcMethod: 'openOverview'},
  });

  // Navigation works during RPC handling
  assert.equal(
    await h.manager.callRpc('navigator', 'openOverview', undefined),
    'navigated',
  );

  assert.deepEqual(effects.slice(1), [
    {
      kind: 'open-panel',
      modId: 'navigator',
      modName: 'Navigator',
      panelId: 'overview',
    },
    {
      kind: 'open-rail',
      modId: 'navigator',
      modName: 'Navigator',
      pageId: 'board',
    },
    {
      kind: 'open-thread',
      modId: 'navigator',
      modName: 'Navigator',
      threadId: 'thread-existing',
    },
    {
      kind: 'open-file',
      modId: 'navigator',
      modName: 'Navigator',
      path: 'src/index.ts',
      line: 42,
    },
  ]);

  // Unknown thread rejected
  await assert.rejects(
    () => h.manager.callRpc('navigator', 'openMissingThread', undefined),
    /no thread with id/,
  );

  // Interactive prompts: pause the short 120ms action timeout while awaiting user response!
  const askPromise = h.manager.callRpc('navigator', 'askAll', undefined);

  // Wait > actionMs (150ms) before answering confirm to prove timeout does NOT kill interactive prompt
  await new Promise(r => setTimeout(r, 150));
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0]!.kind, 'confirm');
  h.manager.respondPrompt({
    requestId: prompts[0]!.requestId,
    cancelled: false,
    value: true,
  });

  await new Promise(r => setTimeout(r, 15));
  assert.equal(prompts.length, 2);
  assert.equal(prompts[1]!.kind, 'pick');
  h.manager.respondPrompt({
    requestId: prompts[1]!.requestId,
    cancelled: false,
    value: 'staging',
  });

  await new Promise(r => setTimeout(r, 15));
  assert.equal(prompts.length, 3);
  assert.equal(prompts[2]!.kind, 'prompt');
  h.manager.respondPrompt({
    requestId: prompts[2]!.requestId,
    cancelled: false,
    value: 'Shipped!',
  });

  assert.deepEqual(await askPromise, {
    ok: true,
    env: 'staging',
    note: 'Shipped!',
  });

  await h.manager.stop();
});

test('Mod Tasks API supports workspaceId and deprecated projectId aliases across list, create, update, and returned items', async () => {
  const wsDir = makeTempDir();

  const items: Array<
    NonNullable<ReturnType<NonNullable<ModManagerDeps['tasks']>['get']>>
  > = [];

  const caps = {} as NonNullable<
    ReturnType<NonNullable<ModManagerDeps['tasks']>['get']>
  >['capabilities'];

  const h = await createHarness(
    [{workspaceId: 'ws-1', workspaceName: 'WS 1', dir: wsDir}],
    {
      tasks: {
        list: filter =>
          items.filter(it => {
            const target = filter?.workspaceId ?? filter?.projectId;

            return !target || it.workspaceId === target;
          }),
        get: id => items.find(it => it.id === id),
        forThread: () => [],
        create: async input => {
          const item = {
            id: 't1',
            source: 'local' as const,
            title: input.title,
            workspaceId: input.workspaceId,
            completed: false,
            plannedFor: null,
            checklist: [],
            createdAt: 1,
            updatedAt: 1,
            capabilities: caps,
          };

          items.push(item);

          return item;
        },
        update: async input => {
          const item = items.find(it => it.id === input.id)!;

          if (input.workspaceId !== undefined) {
            item.workspaceId = input.workspaceId ?? undefined;
          }

          return item;
        },
        linkThread: async () => items[0]!,
        unlinkThread: async () => items[0]!,
      },
    },
  );

  const modDir = join(h.userDir, 'task-compat');
  mkdirSync(modDir, {recursive: true});
  writeFileSync(
    join(modDir, 'mod.json'),
    JSON.stringify({
      id: 'task-compat',
      name: 'Task Compat',
      description: 'Tests Mod Tasks workspaceId/projectId compat',
      host: 'host.mjs',
      permissions: ['tasks.read', 'tasks.write'],
    }),
  );

  writeFileSync(
    join(modDir, 'host.mjs'),
    `export default {
      onStart(ctx) {
        ctx.rpc.handle('roundtrip', async () => {
          const created = await ctx.tasks.create({title: 'Legacy create', projectId: 'ws-1'});
          const updated = await ctx.tasks.update(created.id, {projectId: 'ws-2'});
          const byWs = ctx.tasks.list({workspaceId: 'ws-2'});
          const byProj = ctx.tasks.list({projectId: 'ws-2'});
          return {created, updated, byWs, byProj};
        });
      },
    };`,
  );

  await h.manager.start();
  const out = (await h.manager.callRpc(
    'task-compat',
    'roundtrip',
    undefined,
  )) as {
    created: {workspaceId?: string; projectId?: string};
    updated: {workspaceId?: string; projectId?: string};
    byWs: Array<{id: string}>;
    byProj: Array<{id: string}>;
  };

  assert.equal(out.created.workspaceId, 'ws-1');
  assert.equal(out.created.projectId, 'ws-1');
  assert.equal(out.updated.workspaceId, 'ws-2');
  assert.equal(out.updated.projectId, 'ws-2');
  assert.equal(out.byWs.length, 1);
  assert.equal(out.byProj.length, 1);

  await h.manager.stop();
});
