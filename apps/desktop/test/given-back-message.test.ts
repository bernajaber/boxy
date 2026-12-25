import assert from 'node:assert/strict';
import {after, before, test} from 'node:test';

import {type ComponentType, createElement} from 'react';

import {answerHost, load, render, settle} from './page.ts';

// A message the host refuses goes back to the composer it was written in. The app's own state and composer run here;
// only the host is made up, and refuses everything.

interface AppState {
  session: {threadId: string | null} | null;
  sending: boolean;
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

const asked: {method: string; threadId?: string}[] = [];

const refuse =
  (method: string) =>
  async ({threadId}: {threadId?: string}) => {
    asked.push({method, threadId});
    throw new Error('notes.csv is over 20 MB.');
  };

/** The host opens a thread, or a new thread's page. */
let open: (threadId: string | null) => void;
let app: AppState;
let attachments: Attachments;
let page: Awaited<ReturnType<typeof render>>;
let App: ComponentType<{running: boolean}>;

before(async () => {
  answerHost({
    queueMessage: refuse('queueMessage'),
    sendMessage: refuse('sendMessage'),
    onSessionChanged: (listener: (session: unknown) => void) => {
      open = threadId =>
        listener({projectId: 'p', threadId, events: [], queued: []});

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
        void state.send(text, items, undefined, undefined, typed),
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

  assert.deepEqual(asked, [{method: 'queueMessage', threadId: 'written in'}]);
});

test('the first message of a new thread, refused once the thread is made, goes in its composer', async () => {
  await show(null);
  await settle(() => {
    const sent = app.send('first', []);
    open('made');

    return sent;
  });

  await settle();
  assert.equal(written(), 'first');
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
