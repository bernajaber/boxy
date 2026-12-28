import assert from 'node:assert/strict';
import {chmodSync, mkdirSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {before, test} from 'node:test';

import type {AppState} from '@n8n-werk/protocol/host-api/types';
import {type ComponentType, createElement} from 'react';

import {load, openHost, render, settle, type, until} from './page.ts';

let AgentSessionsPanel: ComponentType<Record<string, unknown>>;

before(async () => {
  ({AgentSessionsPanel} = await load<{
    AgentSessionsPanel: typeof AgentSessionsPanel;
  }>('features/agent-sessions/agent-sessions-panel.tsx'));
});

const NO_MATCH = /No sessions matching/;
const LOGIN = '11111111-1111-4111-8111-111111111111';
const README = '22222222-2222-4222-8222-222222222222';

/**
 * The panel over a real host whose home has two Claude Code sessions. `search` types a query and waits for the
 * host's answer; `answer` stands in for the host's when a test needs to hold or fail it.
 */
async function openPanel() {
  const {dataDir, call} = await openHost();
  const work = join(dataDir, 'work');
  mkdirSync(work);
  const bucket = join(
    dataDir,
    '.claude',
    'projects',
    work.replace(/[^a-zA-Z0-9]/g, '-'),
  );

  mkdirSync(bucket, {recursive: true});

  const session = (id: string, asked: string, answered: string) => {
    const file = join(bucket, `${id}.jsonl`);
    writeFileSync(
      file,
      [
        {type: 'user', cwd: work, message: {role: 'user', content: asked}},
        {type: 'assistant', message: {role: 'assistant', content: answered}},
      ]
        .map(record => `${JSON.stringify(record)}\n`)
        .join(''),
    );

    return file;
  };

  session(LOGIN, 'Fix the login', 'The cookie had the wrong path.');
  const readme = session(README, 'Tidy the README', 'Reworded the intro.');

  const api = window.n8nWerk as unknown as Record<
    string,
    (...args: unknown[]) => Promise<unknown>
  >;

  let answer: (() => Promise<unknown>) | undefined;
  let answered: Promise<unknown> = Promise.resolve();

  let asked = () => {};

  Object.assign(window, {
    n8nWerk: new Proxy(api, {
      get: (target, name: string) =>
        name === 'searchAgentSessions'
          ? (...args: unknown[]) => {
              answered = answer ? answer() : target[name]!(...args);
              asked();

              return answered;
            }
          : target[name],
    }),
  });

  await call('createWorkspace', {
    name: 'p',
    sources: [{kind: 'folder', path: work}],
  });

  const {workspaces} = (await call('getAppState')) as AppState;
  const project = workspaces.find(p => p.name === 'p')!;
  const place = {workspaceId: project.id, worktreeId: null};

  const page = await render(
    createElement(AgentSessionsPanel, {place, active: true}),
  );

  await until(() => /Fix the login/.test(page.text()));

  const box = () =>
    page.find<HTMLInputElement>('input[aria-label="Search sessions"]')!;

  return {
    ...page,
    readme,
    box,
    clear: () => type(box(), ''),
    answerWith: (next: () => Promise<unknown>) => (answer = next),
    search: async (query: string) => {
      const sent = new Promise<void>(resolve => (asked = resolve));
      await type(box(), query);

      const typed = page.text();
      await settle(async () => {
        await sent;
        await answered.catch(() => {});
      });

      return typed;
    },
  };
}

test('a search says it is searching until the host has answered', async () => {
  const panel = await openPanel();
  const typed = await panel.search('frobnicate');
  assert.match(typed, /Searching…/);
  assert.doesNotMatch(typed, NO_MATCH);
  assert.match(panel.text(), NO_MATCH);

  await panel.search('wrong path');
  assert.match(panel.text(), /Fix the login/);
  await panel.unmount();
});

test('a failed search says so, instead of that nothing matches', async () => {
  const panel = await openPanel();
  panel.answerWith(() => Promise.reject(new Error('The disk went away.')));
  await panel.search('wrong path');

  assert.match(panel.text(), /The disk went away\./);
  assert.doesNotMatch(panel.text(), NO_MATCH);

  // Typed again, it's a new search, without the old one's error.
  panel.answerWith(async () => []);
  await panel.clear();
  assert.match(await panel.search('wrong path'), /Searching…/);
  assert.match(panel.text(), NO_MATCH);
  await panel.unmount();
});

test('the search box takes no more than the host does', async () => {
  const panel = await openPanel();
  await panel.search('x'.repeat(panel.box().maxLength));
  assert.match(panel.text(), NO_MATCH);
  await panel.unmount();
});

test(
  'one unreadable session file does not fail the search of the others',
  {skip: process.getuid?.() === 0 || process.platform === 'win32'},
  async () => {
    const panel = await openPanel();
    chmodSync(panel.readme, 0o000);
    await panel.search('wrong path');

    assert.match(panel.text(), /Fix the login/);
    assert.doesNotMatch(panel.text(), NO_MATCH);
    await panel.unmount();
  },
);
