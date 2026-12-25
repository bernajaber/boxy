// What a user writes stays in the thread, or the new thread's page, it was written in, and goes out there. The whole
// app runs here against a real host; only the model's replies are scripted.
import assert from 'node:assert/strict';
import {mkdirSync} from 'node:fs';
import type {Server} from 'node:http';
import {join} from 'node:path';
import {after, test} from 'node:test';

import type {CoreEvent, MessageIntent} from '@n8n-werk/protocol';
import type {
  AppSettings,
  SessionInfo,
  Workspace,
} from '@n8n-werk/protocol/host-api/types';
import {type ComponentType, createElement, type ReactNode} from 'react';

import {load, openHost, render, settle, type, until} from './page.ts';

let page: Awaited<ReturnType<typeof render>>;
let call: Awaited<ReturnType<typeof openHost>>['call'];
let context: Awaited<ReturnType<typeof openHost>>['context'];
let baseURL: string;
let projectId: string;
let dataDir: string;

/** The app's way to the host, whose answers a test can hold. */
let api: Record<string, unknown>;

const workspace = () => call('getWorkspace') as Promise<Workspace>;

async function openApp() {
  const {createFakeModel} = (await import(
    new URL(
      '../../../.agents/skills/verify-werk/fake-model/server.mjs',
      import.meta.url,
    ).href
  )) as {createFakeModel: () => Server};

  const server = createFakeModel();
  await new Promise<void>(up => server.listen(0, '127.0.0.1', up));
  after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  baseURL = `http://127.0.0.1:${address.port}`;

  // The browser asks this of its own undo, which the page here doesn't have.
  Object.assign(document, {queryCommandEnabled: () => true});
  const host = await openHost();
  ({call, context, dataDir} = host);
  api = window.n8nWerk as unknown as Record<string, unknown>;
  // As in a browser: no terminals or windows of its own, and files are read here.
  api.capabilities = {local: false};
  const work = join(host.dataDir, 'work');
  mkdirSync(work);
  const {credentials} = (await call('addCredential', {
    name: 'Fake',
    providerId: 'custom',
    adapter: 'openai-compatible',
    baseURL,
    apiKey: 'fake',
  })) as AppSettings;

  const {models} = (await call(
    'addModels',
    ['fake-main', 'fake-small'].map(modelId => ({
      kind: 'custom',
      name: modelId,
      modelId,
      credentialId: credentials[0]!.id,
      contextWindow: 200_000,
      reasoning: [],
    })),
  )) as AppSettings;

  // Titles and the like leave the script alone.
  await call('updateSettings', {
    smallModelId: models.find(m => m.modelId === 'fake-small')!.id,
    promptSuggestions: false,
  });

  await call('createProject', {
    name: 'app',
    sources: [{kind: 'folder', path: work}],
  });

  projectId = (await workspace()).activeProjectId!;
  const {loadViewState} = await load<{loadViewState(): Promise<void>}>(
    'lib/view-state.ts',
  );

  await loadViewState();
  localStorage.setItem('rokura.panel', 'true');
  localStorage.setItem('rokura.panel.tab', '"schedules"');
  const {App} = await load<{App: ComponentType}>('app/app.tsx');
  const {TooltipProvider} = await load<{
    TooltipProvider: ComponentType<{children: ReactNode}>;
  }>('components/ui/tooltip.tsx');

  page = await render(createElement(TooltipProvider, null, createElement(App)));

  after(() => page.unmount());
  ({host: app} = await load<{host: typeof app}>('lib/host.ts'));
  await until(() => !!box());
}

const box = () => page.find('[aria-label="Message"]');
const written = () => box()?.textContent;
const stop = () => page.find('[title="Stop"], [aria-label="Stop"]');
const file = () => page.find('[title="server.log"]');

/** What the model answers next, a turn each. */
async function script(...turns: object[]) {
  const res = await fetch(`${baseURL}/__fake/script`, {
    method: 'POST',
    body: JSON.stringify({script: {turns}}),
  });

  assert.equal(res.status, 200, await res.text());
}

const write = (text: string) =>
  settle(() => {
    box()!.textContent = text;
    box()!.dispatchEvent(new window.InputEvent('input', {bubbles: true}));
  });

const pressEnter = () =>
  settle(() =>
    box()!.dispatchEvent(
      new window.KeyboardEvent('keydown', {
        key: 'Enter',
        bubbles: true,
        cancelable: true,
      }),
    ),
  );

/** Pastes a file the host refuses: over 20 MB, once it's read. */
const attachTooBig = () =>
  settle(() => {
    const file = Object.assign(new File(['x'], 'server.log'), {
      arrayBuffer: async () => new ArrayBuffer(20 * 1024 * 1024 + 1),
    });

    const paste = new window.Event('paste', {bubbles: true, cancelable: true});
    box()!.dispatchEvent(
      Object.assign(paste, {clipboardData: {files: [file]}}),
    );
  });

/** As the sidebar does: through the app's own host, which shows the thread at once. */
let app: {
  openThread(id: string): Promise<void>;
  newThread(projectId: string): Promise<void>;
};

/** Opens a thread, and waits for its first message to show. */
async function openThread(id: string) {
  const [first] = await sentIn(id);
  await settle(() => app.openThread(id));
  await until(() => page.text().includes(first!) && written() !== undefined);
}

async function openPage() {
  await settle(() => app.newThread(projectId));
  await until(() => page.text().includes('What would you like to do'));
}

/** The turns of a thread, once the agent has finished them all. */
async function turnsIn(id: string) {
  let started: {text: string; intent?: MessageIntent}[] = [];

  await until(async () => {
    const {events} = (await call('threadEventsSince', id, -1)) as {
      events: CoreEvent[];
    };

    started = events.filter(e => e.type === 'turn.started');

    return (
      events.filter(e => e.type === 'turn.finished').length === started.length
    );
  });

  return started;
}

const sentIn = async (id: string) => (await turnsIn(id)).map(t => t.text);

/** What was sent in each of two threads, once there are `count` messages in all. */
async function sent(count: number, a: string, b: string) {
  let texts: string[][] = [];

  await until(async () => {
    texts = [await sentIn(a), await sentIn(b)];

    return texts.flat().length === count;
  });

  return texts;
}

const threads = async () => (await workspace()).threads.map(t => t.id);

/** A thread with one finished turn, left open. */
async function thread(text: string): Promise<string> {
  await script({expect: text, say: `answer to ${text}`});
  await openPage();
  await write(text);
  await pressEnter();
  await until(() => page.text().includes(`answer to ${text}`) && !stop());

  return ((await call('getSession')) as SessionInfo).threadId!;
}

/** Holds the app's calls of one method until it's let go. */
function hold(method: string) {
  let release!: () => void;
  const held = new Promise<void>(resolve => (release = resolve));
  let asked!: () => void;
  const reached = new Promise<void>(resolve => (asked = resolve));

  api[method] = async (...args: unknown[]) => {
    asked();
    await held;

    return call(method, ...args);
  };

  return {
    reached,
    release: () => {
      delete api[method];
      release();
    },
  };
}

test('what is written in the composer stays where it was written', async t => {
  await openApp();
  const {resetNewThread} = await load<{resetNewThread(key: string): void}>(
    'features/composer/kept-drafts.ts',
  );

  t.beforeEach(() => settle(() => resetNewThread(`new:${projectId}:local`)));

  await t.test(
    'Stop stays while the agent works, also after a message is refused',
    async () => {
      await openPage();
      await script({expect: 'a long job', say: 'working on it', hang: true});
      await write('a long job');
      await pressEnter();
      await until(() => page.text().includes('working on it'));
      assert.ok(stop());

      await attachTooBig();
      await write('look at this too');
      await pressEnter();
      await until(() => page.text().includes('is over 20 MB'));
      assert.ok(stop(), 'the agent still works');

      await settle(() => stop()!.click());
      await until(() => !stop());
    },
  );

  await t.test(
    'the first message of a thread, refused, is still on its page after another thread was open',
    async () => {
      const other = await thread('something else');
      await openPage();
      await attachTooBig();
      await write('find the error in this');
      await pressEnter();
      await until(() => written() === 'find the error in this');

      await openThread(other);
      assert.equal(written(), '');
      await openPage();
      assert.equal(written(), 'find the error in this');
      assert.ok(file());
    },
  );

  await t.test(
    'the first message of a thread, refused while another thread is open, waits on its page',
    async () => {
      const other = await thread('in the meantime');
      await openPage();
      await attachTooBig();
      await write('for a new thread');
      const sending = hold('sendMessage');
      await pressEnter();
      await sending.reached;
      await openThread(other);
      sending.release();
      await until(() => page.text().includes('is over 20 MB'));
      assert.equal(written(), '', 'not in the thread that is open');

      await openPage();
      assert.equal(written(), 'for a new thread');
      assert.ok(file());
    },
  );

  await t.test(
    'the first message of a thread that cannot start is back on its page, and no thread is left',
    async t => {
      const before = await threads();
      await openPage();
      await write('almost there');
      let fail!: (err: Error) => void;
      const starting = new Promise<never>((_, reject) => (fail = reject));
      const session = t.mock.method(context.threads, 'session', () => starting);

      await pressEnter();
      await until(() => session.mock.callCount() > 0);
      // Whatever the host sent before this answer is on the page by now.
      await settle(workspace);
      await write('and one more thing');
      fail(new Error('The agent could not start.'));
      await until(() => page.text().includes('The agent could not start.'));
      assert.match(written()!, /almost there\s*and one more thing/);
      assert.deepEqual(await threads(), before);
    },
  );

  await t.test(
    'the first message of a thread, stopped while it starts, is back on its page and never runs',
    async t => {
      const before = await threads();
      await openPage();
      await write('on second thought');
      const real = context.threads.session.bind(context.threads);
      let go!: () => void;
      const starting = new Promise<void>(resolve => (go = resolve));
      t.after(() => go());
      const session = t.mock.method(
        context.threads,
        'session',
        async (id: string) => {
          await starting;

          return real(id);
        },
      );

      const events: CoreEvent[] = [];
      t.after(
        context.events.subscribe((name, event) => {
          if (name === 'event') events.push(event as CoreEvent);
        }),
      );

      await pressEnter();
      await until(() => session.mock.callCount() > 0 && !!stop());
      await settle(() => stop()!.click());
      // Asked after Stop, so the host has that by now.
      await settle(workspace);
      go();
      await until(() => written() === 'on second thought' && !stop());
      assert.doesNotMatch(page.text(), /no longer ready/);
      assert.deepEqual(await threads(), before);
      assert.deepEqual(events, []);
    },
  );

  await t.test(
    'a message sent from a page starts its thread, also when another is open once it arrives',
    async () => {
      const other = await thread('already here');
      const before = await threads();
      await openPage();
      await script({expect: 'start a new one', say: 'started'});
      await write('start a new one');
      const sending = hold('sendMessage');
      await pressEnter();
      await sending.reached;
      await openThread(other);
      await settle(() => sending.release());
      let made: string | undefined;

      await until(async () => {
        made = (await threads()).find(id => !before.includes(id));

        return made !== undefined && (await sentIn(made)).length > 0;
      });

      assert.deepEqual(await sent(2, made!, other), [
        ['start a new one'],
        ['already here'],
      ]);

      assert.equal(((await call('getSession')) as SessionInfo).threadId, other);
    },
  );

  await t.test(
    'a message typed on the page of another project, before that is all there, starts in that project',
    async t => {
      const here = projectId;
      const parentId = await thread('in the other project');
      const work = join(dataDir, 'work2');
      mkdirSync(work);
      await settle(() =>
        call('createProject', {
          name: 'second',
          sources: [{kind: 'folder', path: work}],
        }),
      );

      await until(() => page.text().includes('What would you like to do'));
      const before = await threads();
      let read!: () => void;
      const reading = new Promise<void>(resolve => (read = resolve));
      t.after(() => read());
      const info = context.sessionInfo.bind(context);
      const slow = t.mock.method(
        context,
        'sessionInfo',
        async (withEvents?: boolean) => {
          await reading;

          return info(withEvents);
        },
      );

      await settle(() =>
        call('newThread', here, undefined, undefined, parentId),
      );

      await settle(workspace);
      await script({expect: 'look into it', say: 'looking'});
      await write('look into it');
      await pressEnter();
      let made: Workspace['threads'][number] | undefined;

      await until(async () => {
        made = (await workspace()).threads.find(x => !before.includes(x.id));

        return made !== undefined;
      });

      slow.mock.restore();
      await settle(read);
      assert.deepEqual([made!.projectId, made!.startedBy], [here, parentId]);
      await until(() => page.text().includes('looking') && !stop());
    },
  );

  await t.test(
    'text stays on its page while a thread opened elsewhere is on its way, and starts a thread there',
    async t => {
      const here = projectId;
      const other = await thread('opened elsewhere');
      const work = join(dataDir, 'work3');
      mkdirSync(work);
      await settle(() =>
        call('createProject', {
          name: 'third',
          sources: [{kind: 'folder', path: work}],
        }),
      );

      const third = (await workspace()).activeProjectId!;
      await until(() => page.text().includes('What would you like to do'));
      await write('for the third project');
      const before = await threads();
      let read!: () => void;
      const reading = new Promise<void>(resolve => (read = resolve));
      t.after(() => read());
      const info = context.sessionInfo.bind(context);
      const slow = t.mock.method(
        context,
        'sessionInfo',
        async (withEvents?: boolean) => {
          await reading;

          return info(withEvents);
        },
      );

      await settle(() => call('openThread', other));
      await settle(workspace);
      assert.equal(written(), 'for the third project');
      await script({expect: 'for the third project', say: 'started'});
      await pressEnter();
      let made: Workspace['threads'][number] | undefined;

      await until(async () => {
        made = (await workspace()).threads.find(x => !before.includes(x.id));

        return made !== undefined;
      });

      slow.mock.restore();
      await settle(read);
      assert.equal(made!.projectId, third);
      assert.deepEqual(await sentIn(made!.id), ['for the third project']);
      await until(() => page.text().includes('answer to opened elsewhere'));
      assert.equal((await workspace()).activeProjectId, here);
    },
  );

  await t.test(
    'a message goes to the thread it was written in, also when another is open once it arrives',
    async () => {
      const here = await thread('written here');
      const other = await thread('not here');
      await openThread(here);
      await script({expect: 'and this', say: 'done'});
      await write('and this');
      const sending = hold('sendMessage');
      await pressEnter();
      await sending.reached;
      await openThread(other);
      await settle(() => sending.release());
      assert.deepEqual(await sent(3, here, other), [
        ['written here', 'and this'],
        ['not here'],
      ]);
    },
  );

  await t.test(
    'a stopped turn is continued in its own thread, also when another is open once that arrives',
    async () => {
      const other = await thread('not stopped');
      await openPage();
      await script(
        {expect: 'stop this', say: 'got as far as this', hang: true},
        {say: 'the rest'},
      );

      await write('stop this');
      await pressEnter();
      await until(() => page.text().includes('got as far as'));
      await settle(() => stop()!.click());
      const here = ((await call('getSession')) as SessionInfo).threadId!;

      const again = () =>
        [...document.querySelectorAll('button')].find(
          b => b.textContent === 'Continue',
        );

      await until(() => !!again());
      const sending = hold('sendMessage');
      await settle(() => again()!.click());
      await sending.reached;
      await openThread(other);
      await settle(() => sending.release());
      const [inHere, inOther] = await sent(3, here, other);
      assert.equal(inHere!.length, 2);
      assert.deepEqual(inOther, ['not stopped']);
    },
  );

  await t.test(
    'a message sent again with a new key goes to its own thread',
    async () => {
      const other = await thread('unrelated');
      await openPage();
      await script(
        {
          expect: 'overlap',
          error: {status: 401, message: 'Incorrect API key provided'},
        },
        {expect: 'Reply with OK', say: 'OK'},
        {expect: 'overlap', say: 'done'},
      );

      const again = 'why does the header overlap';
      const intent = {kind: 'resolve', paths: ['header.css']};
      await call('sendMessage', {text: again, attachments: [], intent});
      await until(() => !!page.find('input[type="password"]'));
      const failed = ((await call('getSession')) as SessionInfo).threadId!;

      const checking = hold('testModelKey');
      await type(
        page.find<HTMLInputElement>('input[type="password"]')!,
        'new-key',
      );

      await settle(() =>
        page
          .find('input[type="password"]')!
          .closest('form')!
          .dispatchEvent(
            new window.Event('submit', {bubbles: true, cancelable: true}),
          ),
      );

      await checking.reached;
      await openThread(other);
      await settle(() => checking.release());
      assert.deepEqual(await sent(3, failed, other), [
        [again, again],
        ['unrelated'],
      ]);

      assert.deepEqual(
        (await turnsIn(failed)).map(turn => turn.intent),
        [intent, intent],
      );
    },
  );

  await t.test(
    'text typed on the page while its first message is on its way stays there',
    async () => {
      await openPage();
      await script({expect: 'the first', say: 'on it'});
      await write('the first');
      const sending = hold('sendMessage');
      await pressEnter();
      await sending.reached;
      await write('and another idea');
      await settle(() => sending.release());
      await until(() => page.text().includes('on it') && !stop());
      await openPage();
      assert.equal(written(), 'and another idea');
    },
  );

  await t.test(
    'a schedule being typed is not added to the thread opened next',
    async () => {
      const a = await thread('with a schedule');
      const b = await thread('without one');
      await openThread(a);

      const form = () =>
        page.find<HTMLInputElement>('[aria-label="Schedule message"]');

      await settle(() => page.find('[aria-label="Add a schedule"]')!.click());
      await type(form()!, 'check the deploy');
      await openThread(b);
      assert.ok(!form(), 'the form stays with its thread');
    },
  );
});
