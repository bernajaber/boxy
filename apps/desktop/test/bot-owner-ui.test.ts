import assert from 'node:assert/strict';
import test, {before} from 'node:test';

import type {ThreadSummary} from '@n8n-werk/protocol/host-api/types';
import {
  type ComponentType,
  type Context,
  createElement,
  type ReactNode,
} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';

import type {BotOwner} from '../src/renderer/src/features/bots/bot-owner';

const owner: BotOwner = {
  id: 'foreman',
  name: 'Foreman',
  threadId: 'chat-foreman',
  face: 'citrus',
  shape: 'puff',
};

const thread = (extra: Partial<ThreadSummary> = {}): ThreadSummary => ({
  id: 't',
  workspaceId: 'p',
  worktreeId: null,
  placement: 'local',
  title: 'Fix it',
  createdAt: 1,
  updatedAt: 2,
  status: 'idle',
  archivedAt: null,
  unread: false,
  interrupted: false,
  failed: false,
  startedBy: owner.threadId,
  ...extra,
});

// Loaded dynamically so tsconfig.node.json does not need JSX/DOM settings for renderer .tsx modules.
const src = '../src/renderer/src';

const load = async <T>(file: string) => (await import(`${src}/${file}`)) as T;

let BotOwnersContext: Context<readonly BotOwner[]>;
let ThreadStatusMark: ComponentType<{thread: ThreadSummary; titled?: boolean}>;

before(async () => {
  ({BotOwnersContext} = await load<{
    BotOwnersContext: typeof BotOwnersContext;
  }>('features/bots/bot-owner-context.ts'));

  ({ThreadStatusMark} = await load<{
    ThreadStatusMark: typeof ThreadStatusMark;
  }>('features/sidebar/thread-row.tsx'));
});

const withBots = (child: ReactNode) =>
  renderToStaticMarkup(
    createElement(BotOwnersContext.Provider, {value: [owner]}, child),
  );

const mark = (extra: Partial<ThreadSummary>, titled = true) =>
  withBots(createElement(ThreadStatusMark, {thread: thread(extra), titled}));

const FACE = 'viewBox="0 0 100 100"';

test("a bot's working thread shows its face with a small spinner", () => {
  const html = mark({status: 'running'});
  assert.ok(html.includes(FACE));
  assert.ok(html.includes('aria-label="Foreman is working on this"'));
  assert.ok(html.includes('animate-spinner'));
  assert.ok(!html.includes('bg-attention') && !html.includes('bg-danger'));
  // What it does now wins over how the last turn ended.
  const again = mark({status: 'running', failed: true, unread: true});
  assert.ok(again.includes('animate-spinner') && !again.includes('bg-danger'));
  // Only work in progress spins.
  for (const extra of [
    {status: 'waiting'},
    {failed: true},
    {interrupted: true},
    {unread: true},
  ] as const)
    assert.ok(!mark(extra).includes('animate-spinner'), JSON.stringify(extra));
});

test("a bot's thread that needs you or is stuck keeps the face and gets the app's dot", () => {
  const waiting = mark({status: 'waiting'});
  assert.ok(waiting.includes(FACE) && waiting.includes('bg-attention'));
  assert.ok(waiting.includes('aria-label="Foreman needs your input"'));

  for (const how of ['failed', 'interrupted'] as const) {
    const stuck = mark({[how]: true, unread: true});
    assert.ok(stuck.includes(FACE) && stuck.includes('bg-danger'), how);
    assert.ok(stuck.includes('aria-label="Foreman is stuck"'), how);
  }
});

test("a bot's finished thread keeps its face with the unread dot, and shows nothing once read", () => {
  const done = mark({unread: true});
  assert.ok(done.includes(FACE) && done.includes('bg-unread'));
  assert.ok(done.includes('aria-label="Unread, run by Foreman"'));
  assert.equal(mark({}), '');
});

test("the user's own thread keeps the spinner and dots it had", () => {
  for (const extra of [
    {status: 'running'},
    {status: 'waiting'},
    {failed: true},
    {interrupted: true},
    {unread: true},
  ] as const) {
    const html = mark({...extra, startedBy: undefined});
    assert.ok(html && !html.includes(FACE), JSON.stringify(extra));
    assert.ok(!html.includes('Foreman'));
  }
});

test('an untitled mark names nobody: what is around it does', () => {
  const html = mark({status: 'running'}, false);
  assert.ok(html.includes(FACE) && !html.includes('aria-label'));
});
