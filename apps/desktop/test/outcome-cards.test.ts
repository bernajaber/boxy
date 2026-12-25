// The commit and conflict cards against a real host and real git: an agent (a scripted model behind a local HTTP
// endpoint) carries out the request, and the card has to say what git did, not what the agent tried.
import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import type {Server} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {after, before, test, type TestContext} from 'node:test';

import {
  connectInMemory,
  createHost,
  HOST_FLAG_DEFAULTS,
  passthroughImages,
  plainCipher,
} from '@n8n-werk/host';
import type {CoreEvent, MessageIntent} from '@n8n-werk/protocol';
import {localSandboxes} from '@n8n-werk/sandbox';
import {type ComponentType, createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';

import {commitOutcomes} from '../src/renderer/src/features/transcript/commit-outcomes';
import {resolveOutcomes} from '../src/renderer/src/features/transcript/resolve-outcomes';
import {
  emptyTranscript,
  reduce,
  snapshotsOf,
} from '../src/renderer/src/features/transcript/transcript-reducer';
import {commitRequest} from '../src/renderer/src/lib/commit-message';

const RENDERER = join(import.meta.dirname, '..', 'src', 'renderer', 'src');

type Card = ComponentType<Record<string, unknown>>;
let CommitRequestCard: Card;
let ResolveRequestCard: Card;
let createFakeModel: () => Server;

before(async () => {
  const cards = join(RENDERER, 'features/transcript');
  ({CommitRequestCard} = await import(join(cards, 'commit-request.tsx')));
  ({ResolveRequestCard} = await import(join(cards, 'resolve-request.tsx')));
  ({createFakeModel} = await import(
    new URL(
      '../../../.agents/skills/verify-werk/fake-model/server.mjs',
      import.meta.url,
    ).href
  ));
});

const root = mkdtempSync(join(tmpdir(), 'outcome-cards-'));
after(() => rmSync(root, {recursive: true, force: true}));

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {cwd, encoding: 'utf8', stdio: 'pipe'}).trim();

const head = (dir: string) => git(dir, 'rev-parse', '--short', 'HEAD');

const merging = (dir: string) =>
  spawnSync('git', ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], {cwd: dir})
    .status === 0;

function commitFile(dir: string, text: string, message: string) {
  writeFileSync(join(dir, 'a.txt'), text);
  git(dir, 'add', 'a.txt');
  git(dir, 'commit', '-qm', message);
}

/** A repository on main with one commit, in a folder of its own. */
function repo(): string {
  const dir = join(mkdtempSync(join(root, 'repo-')), 'app');
  mkdirSync(dir);
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 't@t');
  git(dir, 'config', 'user.name', 't');
  git(dir, 'config', 'commit.gpgsign', 'false');
  commitFile(dir, 'one\n', 'init');

  return dir;
}

/** `repo` with a change staged, as the app leaves it before it asks the agent to commit. */
function staged(): string {
  const dir = repo();
  writeFileSync(join(dir, 'a.txt'), 'one\ntwo\n');
  git(dir, 'add', 'a.txt');

  return dir;
}

const rejectCommits = (dir: string) =>
  writeFileSync(
    join(dir, '.git/hooks/pre-commit'),
    '#!/bin/sh\necho "lint failed: a.txt" >&2\nexit 1\n',
    {mode: 0o755},
  );

/** `repo` stopped in a merge, or a rebase, with `a.txt` conflicted. */
function conflicted(operation: 'merge' | 'rebase'): string {
  const dir = repo();
  git(dir, 'checkout', '-qb', 'other');
  commitFile(dir, 'theirs\n', 'theirs');
  git(dir, 'checkout', '-q', 'main');
  commitFile(dir, 'ours\n', 'ours');
  const stopped = spawnSync('git', [operation, 'other'], {cwd: dir});
  assert.notEqual(stopped.status, 0);

  return dir;
}

const sh = (command: string | string[]) => ({
  name: 'run_script',
  args: {title: 'Git', code: `return await sh(${JSON.stringify(command)});`},
});

const runCommand = (command: string) => ({
  name: 'run_command',
  args: {command},
});

/** Sends `message` to an agent in `dir` that makes `calls`, one per step, and gives the card its turn ends with. */
async function ask(
  t: TestContext,
  dir: string,
  message: {text: string; intent: MessageIntent},
  calls: {name: string; args: object}[],
  featureFlags = HOST_FLAG_DEFAULTS,
) {
  const server = createFakeModel();
  await new Promise<void>(up => server.listen(0, '127.0.0.1', up));
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const baseURL = `http://127.0.0.1:${address.port}`;
  await fetch(`${baseURL}/__fake/script`, {
    method: 'POST',
    body: JSON.stringify({
      script: {
        turns: [...calls.map(call => ({tools: [call]})), {say: 'Done.'}],
      },
    }),
  });

  const dataDir = join(dir, '..', 'data');
  const host = await createHost({
    env: {
      dataDir,
      homeDir: dataDir,
      cipher: plainCipher,
      images: passthroughImages,
      sandboxes: localSandboxes('none'),
      featureFlags,
    },
    loadCatalog: false,
  });

  const client = connectInMemory(
    host.dispatcher(() => ({}) as never),
    host.events,
    {json: true},
  );

  t.after(async () => {
    client.close();
    await host.dispose();
  });

  const {credentials} = await client.invoke('addCredential', {
    name: 'Fake',
    providerId: 'custom',
    adapter: 'openai-compatible',
    baseURL,
    apiKey: 'fake',
  });

  const {models} = await client.invoke('addModels', [
    {
      kind: 'custom',
      name: 'Fake',
      modelId: 'fake-main',
      credentialId: credentials[0]!.id,
      contextWindow: 200_000,
      reasoning: [],
    },
  ]);

  const {store} = host.context;
  const project = store.createProject({
    name: 'app',
    sources: [{kind: 'folder', path: dir}],
  });

  const thread = store.createThread(project.id, 'Cards', models[0]!.id);
  store.updateThread(thread.id, {policy: 'yolo'});

  const events: CoreEvent[] = [];

  let arrived = () => {};

  client.on('event', e => {
    if (e.sessionId !== thread.id) return;
    events.push(e);
    arrived();
  });

  const until = (seen: (e: CoreEvent) => boolean) =>
    new Promise<void>(done => {
      arrived = () => events.some(seen) && done();
      arrived();
    });

  const read = () => {
    const outcomes =
      message.intent.kind === 'commit' ? commitOutcomes : resolveOutcomes;

    // One event at a time, as they come in, the card reads a snapshot that only the events it depends on renew.
    const {items} = events.reduce(
      (state, event) => reduce(state, {type: 'event', event}),
      emptyTranscript,
    );

    const kind = message.intent.kind === 'commit' ? 'commits' : 'resolves';
    const [outcome] = outcomes(snapshotsOf(items)![kind]).values();

    // Opened again, the thread reads its saved events at once: the card must say the same.
    const saved = reduce(emptyTranscript, {type: 'load', events});
    assert.deepEqual([...outcomes(saved.items).values()], [outcome]);

    return outcome;
  };

  await client.invoke('messageThread', thread.id, {
    ...message,
    attachments: [],
  });

  await until(e => e.type === 'turn.finished');
  const {intent} = message;
  const outcome = read();

  return {
    outcome,
    text: renderToStaticMarkup(
      createElement(
        intent.kind === 'commit' ? CommitRequestCard : ResolveRequestCard,
        {...intent, outcome, running: false},
      ),
    )
      .replace(/<[^>]+>/g, '\n')
      .split('\n')
      .filter(Boolean),
    /** The outcome once the command left running in the background has ended. */
    landed: async () => {
      await until(e => e.type === 'job.updated' && e.state === 'exited');

      return read();
    },
  };
}

const askCommit = (
  t: TestContext,
  dir: string,
  calls: {name: string; args: object}[],
  flags = HOST_FLAG_DEFAULTS,
) => ask(t, dir, commitRequest(['a.txt']), calls, flags);

const askResolve = (
  t: TestContext,
  dir: string,
  operation: 'merge' | 'rebase',
  calls: {name: string; args: object}[],
) =>
  ask(
    t,
    dir,
    {
      text: 'Resolve the conflicts.',
      intent: {kind: 'resolve', paths: ['a.txt'], operation},
    },
    calls,
  );

const NO_SCRIPT_MODE = {...HOST_FLAG_DEFAULTS, scriptMode: false};

test('a commit made with the default settings shows as committed, with the hash and message git has', async t => {
  const dir = staged();
  const {outcome, text} = await askCommit(t, dir, [
    sh('git diff --cached'),
    sh('git commit -m "feat: add two"'),
  ]);

  assert.equal(git(dir, 'log', '-1', '--format=%s'), 'feat: add two');
  assert.deepEqual(outcome, {
    status: 'committed',
    message: 'feat: add two',
    hash: head(dir),
  });

  assert.equal(text[0], 'Committed');
});

test('a commit a hook refused shows as failed', async t => {
  const dir = staged();
  rejectCommits(dir);
  const before = head(dir);
  const {text} = await askCommit(t, dir, [
    sh('git commit -m "feat: add two" && git push'),
  ]);

  assert.equal(head(dir), before);
  assert.equal(text[0], 'Commit failed');
});

test('with Script mode off, a refused commit shows as failed and a rejected push does not show as pushed', async t => {
  const refused = staged();
  rejectCommits(refused);
  const commit = runCommand('git commit -m "feat: add two"');
  assert.equal(
    (await askCommit(t, refused, [commit], NO_SCRIPT_MODE)).text[0],
    'Commit failed',
  );

  const dir = staged();
  const {outcome} = await askCommit(
    t,
    dir,
    [commit, runCommand('git push')],
    NO_SCRIPT_MODE,
  );

  assert.deepEqual(outcome, {
    status: 'committed',
    message: 'feat: add two',
    hash: head(dir),
  });
});

test('a commit whose message is not in the command shows the subject git printed, or that it went through', async t => {
  const dir = staged();
  writeFileSync(join(dir, '..', 'message'), 'feat: add two\n');
  const loud = await askCommit(t, dir, [sh('git commit -F ../message')]);
  assert.deepEqual(loud.text.slice(0, 1), ['Committed']);
  assert.ok(loud.text.includes('feat: add two'));

  const other = staged();
  writeFileSync(join(other, '..', 'message'), 'feat: add two\n');
  const quiet = await askCommit(t, other, [sh('git commit -qF ../message')]);
  assert.equal(quiet.text[0], 'Committed');
  assert.ok(quiet.text.includes('The commit went through.'));
});

test('a long message passed as arguments shows the subject git has, and a short one shows whole', async t => {
  const long = staged();
  const body = "It doesn't lose the second line. ".repeat(12).trim();
  const cut = await askCommit(t, long, [
    sh(['git', 'commit', '-m', "fix: don't drop lines", '-m', body]),
  ]);

  assert.equal(git(long, 'log', '-1', '--format=%b'), body);
  assert.ok(cut.text.includes('fix: don&#x27;t drop lines'));

  const short = staged();
  const message = "fix: don't drop lines\n\nIt's the last one.";
  const {outcome} = await askCommit(t, short, [
    sh(['git', '-C', short, 'commit', '-m', message]),
  ]);

  assert.deepEqual(outcome, {
    status: 'committed',
    message,
    hash: head(short),
  });
});

test('a commit that a slow hook moved to the background shows as committed once it lands', async t => {
  const dir = staged();
  const go = join(dir, '..', 'go');
  writeFileSync(
    join(dir, '.git/hooks/pre-commit'),
    `#!/bin/sh\nuntil [ -e "${go}" ]; do sleep 0.05; done\n`,
    {mode: 0o755},
  );

  const before = head(dir);
  const {outcome, landed} = await askCommit(t, dir, [
    {
      name: 'run_script',
      args: {
        title: 'Commit',
        code: `return await sh('git commit -m "feat: add two"', {timeoutMs: 1000});`,
      },
    },
  ]);

  assert.equal(head(dir), before);
  assert.deepEqual(outcome, {status: 'pending', message: 'feat: add two'});

  writeFileSync(go, '');
  assert.deepEqual(await landed(), {
    status: 'committed',
    message: 'feat: add two',
    hash: head(dir),
  });
});

test('a refused commit does not show as committed when the shell hides that git refused it', async t => {
  const dir = staged();
  rejectCommits(dir);
  const {outcome} = await askCommit(t, dir, [
    sh('git commit -m "feat: add two" 2>&1 | tail -3'),
    sh('git commit -m "feat: add two"; git status --short'),
  ]);

  assert.deepEqual(outcome, {status: 'pending', message: 'feat: add two'});
});

test('a commit whose hook was killed shows as failed', async t => {
  const dir = staged();
  writeFileSync(
    join(dir, '.git/hooks/pre-commit'),
    '#!/bin/sh\nkill -9 $PPID\n',
    {mode: 0o755},
  );

  const before = head(dir);
  const {text} = await askCommit(
    t,
    dir,
    [runCommand('git commit -m "feat: add two"')],
    NO_SCRIPT_MODE,
  );

  assert.equal(head(dir), before);
  assert.equal(text[0], 'Commit failed');
});

test('a merge shows as resolved only when git finished it', async t => {
  const dir = conflicted('merge');
  const refused = await askResolve(t, dir, 'merge', [
    sh('git commit --no-edit'),
  ]);

  assert.ok(merging(dir));
  assert.equal(refused.text[0], 'Conflict resolution failed');

  const done = conflicted('merge');
  const {outcome} = await askResolve(t, done, 'merge', [
    sh('echo both > a.txt && git add a.txt'),
    sh('git commit --no-edit'),
  ]);

  assert.ok(!merging(done));
  assert.deepEqual(outcome, {
    status: 'resolved',
    operation: 'merge',
    hash: head(done),
  });
});

test('a rebase the agent committed in but never continued does not show as resolved', async t => {
  const dir = conflicted('rebase');
  const calls = [
    sh('echo both > a.txt && git add a.txt'),
    sh('git commit -m "both"'),
  ];

  const left = await askResolve(t, dir, 'rebase', calls);
  assert.match(git(dir, 'status'), /rebase in progress/);
  assert.equal(left.text[0], 'Resolve rebase conflicts');

  const done = conflicted('rebase');
  const {text} = await askResolve(t, done, 'rebase', [
    ...calls,
    sh('git rebase --continue'),
  ]);

  assert.doesNotMatch(git(done, 'status'), /rebase in progress/);
  assert.equal(text[0], 'Rebase conflicts resolved');
});
