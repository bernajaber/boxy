import assert from 'node:assert/strict';
import {after, before, test} from 'node:test';

import {type ComponentType, createElement} from 'react';

import {answerHost, load, render, settle} from './page.ts';

// A message the host refuses goes back to the composer it was written in. The app's own state and composer run here;
// only the host is made up, and refuses everything.

interface AppState {
  session: {threadId: string | null} | null;
  sending: boolean;
  transcript: {running: boolean};
  restored: unknown;
  clearRestored: () => void;
  stop: () => void;
  draft(text: string): void;
  send(...message: unknown[]): Promise<boolean>;
  queue(...message: unknown[]): Promise<boolean>;
}

interface Attachments {
  items: {file: File}[];
  add(files: File[]): void;
}

const asked: {
  method: string;
  threadId?: string;
  to?: unknown;
  freshWorktree?: true;
}[] = [];

const refuse =
  (method: string) => async (input: Omit<(typeof asked)[number], 'method'>) => {
    asked.push({method, ...input});
    throw new Error('notes.csv is over 20 MB.');
  };

/** The host opens a thread, or a new thread's page. */
let open: (threadId: string | null, eventsOmitted?: boolean) => void;
/** The host says what is open; that thread or page itself comes after. */
let openWorkspace: (projectId: string, threadId?: string) => void;
let pushes = 0;
let push: (event: unknown) => void;
/** What the host answers when asked for the whole session. */
let fetched: Promise<unknown> = Promise.resolve(null);
let since = async (missed: unknown) => missed;
const turn = [
  {type: 'turn.started', text: 'quick', attachments: []},
  {
    type: 'turn.finished',
    status: 'completed',
    usage: {inputTokens: 1, outputTokens: 1},
  },
].map((event, seq) => ({...event, sessionId: 'quick', turnId: 't', seq}));

let app: AppState;
let attachments: Attachments;
let page: Awaited<ReturnType<typeof render>>;
let App: ComponentType<{running: boolean}>;

before(async () => {
  answerHost({
    queueMessage: refuse('queueMessage'),
    sendMessage: refuse('sendMessage'),
    onSessionChanged: (listener: (session: unknown) => void) => {
      open = (threadId, omitted) =>
        listener({
          projectId: 'p',
          threadId,
          events: [],
          queued: [],
          ...(omitted && {eventsOmitted: true}),
        });

      return () => {};
    },
    onEventBatch: (listener: (events: unknown[]) => void) => {
      push = event => listener([event]);

      return () => {};
    },
    getSession: () => fetched,
    threadEventsSince: (_: string, seq: number) =>
      since({resumed: true, events: turn.slice(seq + 1)}),
    getWorkspaceChanges: async () => [],
    onWorkspaceUpdate: (listener: (update: unknown) => void) => {
      openWorkspace = (projectId, threadId) =>
        listener({
          kind: 'full',
          cursor: {epoch: 'e', seq: ++pushes},
          workspace: {
            projects: [],
            threads: [],
            activeProjectId: projectId,
            activeThreadId: threadId ?? null,
            activeWorktreeId: null,
            activePlacement: 'local',
          },
        });

      return () => {};
    },
  });

  const {useAppState} = await load<{useAppState(on: object): AppState}>(
    'app/use-app-state.ts',
  );

  const {useAttachments} = await load<{
    useAttachments(key: string): Attachments;
  }>('features/composer/use-attachments.ts');

  const {Composer} = await load<{
    Composer: ComponentType<Record<string, unknown>>;
  }>('features/composer/composer.tsx');

  const see = (state: AppState, files: Attachments) => {
    app = state;
    attachments = files;
  };

  App = ({running}) => {
    const state = useAppState({onSettingsLoaded() {}, onSessionShown() {}});
    const draftKey = state.session?.threadId ?? 'new:';
    const files = useAttachments(draftKey);
    see(state, files);

    return createElement(Composer, {
      draftKey,
      running,
      disabled: false,
      sending: state.sending,
      restored: state.restored,
      onRestored: state.clearRestored,
      attachments: files,
      onStop: state.stop,
      onSend: (text: string, items: unknown[], typed: boolean) =>
        void state.send(text, items, undefined, state.session?.threadId, typed),
      onQueue: (text: string, items: unknown[], typed: boolean) =>
        void state.queue(text, items, undefined, undefined, undefined, typed),
    });
  };

  page = await render(createElement(App, {running: true}));
});

after(() => page.unmount());

const show = (threadId: string | null) => settle(() => open(threadId));
const written = () => page.find('[aria-label="Message"]')?.textContent;
const files = () => attachments.items.map(a => a.file.name);

/** Writes a message with a file. */
async function write(text: string) {
  await settle(() => app.draft(text));
  await settle(() => attachments.add([new File(['x'], 'notes.csv')]));
  assert.deepEqual([written(), files()], [text, ['notes.csv']]);
}

const pressEnter = () =>
  page.find('[aria-label="Message"]')?.dispatchEvent(
    new window.KeyboardEvent('keydown', {
      key: 'Enter',
      bubbles: true,
      cancelable: true,
    }),
  );

for (const [how, running] of [
  ['queueMessage', true],
  ['sendMessage', false],
] as const) {
  test(`a refused message is back in its composer, with its file (${how})`, async () => {
    await page.rerender(createElement(App, {running}));
    await show(how);
    asked.length = 0;
    await write('look at this');
    await settle(pressEnter);
    await settle();
    assert.deepEqual(
      asked.map(a => a.method),
      [how],
    );

    assert.deepEqual([written(), files()], ['look at this', ['notes.csv']]);
  });

  test(`a message refused after another thread was opened waits for its own (${how})`, async () => {
    await page.rerender(createElement(App, {running}));
    await show(`${how} a`);
    await write('for a');
    await settle(() => {
      pressEnter();
      open(`${how} b`);
    });

    await settle();
    assert.deepEqual([written(), files()], ['', []]);
    await show(`${how} a`);
    assert.deepEqual([written(), files()], ['for a', ['notes.csv']]);
  });
}

test('a message goes to the thread it was written in, also when another is opened as it is sent', async () => {
  await show('written in');
  asked.length = 0;
  await settle(() => {
    const sent = app.queue('for it', []);
    open('opened');

    return sent;
  });

  assert.partialDeepStrictEqual(asked, [
    {method: 'queueMessage', threadId: 'written in'},
  ]);
});

test('a message for what the host opened just before is given back there, not in the thread shown until then', async () => {
  await show('shown until then');
  await settle(() => {
    const sent = app.send('for the new page', []);
    open(null);

    return sent;
  });

  await settle();
  assert.equal(written(), 'for the new page');
  await show('shown until then');
  assert.equal(written(), '');
});

test('a message from a new page goes to its project, also while another one is being opened', async () => {
  await settle(() => openWorkspace('p'));
  await show(null);
  asked.length = 0;
  await settle(async () => {
    openWorkspace('another');
    // It has arrived, and isn't drawn yet.
    await new Promise(resolve => setImmediate(resolve));

    return app.send('for p', [], undefined, null);
  });

  assert.partialDeepStrictEqual(asked, [{to: {projectId: 'p'}}]);
});

test('a message from a page set to start in a new worktree does, also while a thread is being opened', async t => {
  const {setStartThreadsIn} = await load<{
    setStartThreadsIn(value: string): void;
  }>('features/composer/fresh-worktree.ts');

  await settle(() => openWorkspace('p'));
  await show(null);
  setStartThreadsIn('worktree');
  t.after(() => setStartThreadsIn('checkout'));
  asked.length = 0;
  await settle(() => openWorkspace('p', 'a thread'));
  await settle(() => app.send('in a worktree', [], undefined, null));
  assert.partialDeepStrictEqual(asked, [
    {to: {projectId: 'p'}, freshWorktree: true},
  ]);
});

test('two refused messages are both given back', async () => {
  await show('two');
  await settle(() => Promise.all([app.queue('one', []), app.queue('two', [])]));
  await settle();
  assert.match(written() ?? '', /one/);
  assert.match(written() ?? '', /two/);
});

test("a prompt the app wrote isn't put in the composer", async () => {
  await show('prompt');
  await settle(() => app.queue('continue', [], {kind: 'resume'}));
  await settle();
  assert.equal(written(), '');
});

test('a turn that ends while its thread is fetched is shown as ended', async () => {
  await show(null);
  let answer!: (session: unknown) => void;
  fetched = new Promise(resolve => (answer = resolve));
  await settle(() => open('quick', true));
  await settle(() => push(turn[1]));
  await settle(() =>
    answer({
      projectId: 'p',
      threadId: 'quick',
      events: turn.slice(0, 1),
      queued: [],
    }),
  );

  await settle();
  assert.equal(app.session?.threadId, 'quick');
  assert.equal(app.transcript.running, false);
});

test('a turn that ends while its thread is fetched twice is shown as ended', async () => {
  await show(null);
  const snapshot = {
    projectId: 'p',
    threadId: 'quick',
    events: turn.slice(0, 1),
    queued: [],
  };

  const fetches: ((session: unknown) => void)[] = [];
  const asks: ((missed: unknown) => void)[] = [];

  while (fetches.length < 2) {
    fetched = new Promise(resolve => fetches.push(resolve));
    await settle(() => open('quick', true));
  }

  since = () => new Promise(resolve => asks.push(resolve));
  await settle(() => fetches[0]!(snapshot));
  await settle(() => push(turn[1]));
  await settle(() => fetches[1]!(snapshot));
  await settle(() => asks[0]!({resumed: true, events: []}));
  await settle(() => asks[1]!({resumed: true, events: turn.slice(1)}));
  assert.equal(app.transcript.running, false);
});
