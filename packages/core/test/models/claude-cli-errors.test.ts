import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {setTimeout as wait} from 'node:timers/promises';

import {
  ClaudeCliError,
  claudeSignIn,
  inspectClaudeCliSession,
} from '../../src/index.ts';

/** A fake `claude` whose answers are given per run. */
function fakeClaude(body: string): {path: string; done(): void} {
  const dir = mkdtempSync(join(tmpdir(), 'loop-claude-errors-'));
  const path = join(dir, 'claude.mjs');
  writeFileSync(
    path,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
const version = process.env.FAKE_VERSION ?? '9.9.9';
if (args.includes('--version')) { console.log(version + ' (Claude Code)'); process.exit(0); }
${body}
`,
    'utf8',
  );

  chmodSync(path, 0o755);

  return {path, done: () => rmSync(dir, {recursive: true, force: true})};
}

async function failure(body: string, env: Record<string, string> = {}) {
  const fake = fakeClaude(body);
  const saved = {...process.env};
  Object.assign(process.env, env);

  try {
    await claudeSignIn({
      signal: new AbortController().signal,
      command: fake.path,
    });

    assert.fail('expected sign-in to fail');
  } catch (err) {
    assert.ok(err instanceof ClaudeCliError, String(err));

    return err;
  } finally {
    process.env = saved;
    fake.done();
  }
}

test('a failed browser login says so plainly and keeps Claude Code output as detail', async () => {
  const err = await failure(`
if (args[0] === 'auth' && args[1] === 'status') { console.log(JSON.stringify({loggedIn: false})); process.exit(0); }
if (args[0] === 'auth' && args[1] === 'login') { console.log('Opening browser to sign in…'); console.error('OAuth error: access_denied'); process.exit(1); }
`);

  assert.equal(err.problem, 'login-failed');
  assert.equal(err.code, 'claude-cli.login-failed');
  assert.doesNotMatch(err.message, /OAuth error|Opening browser|exit 1/);
  assert.match(err.detail ?? '', /exited with code 1/);
  assert.match(err.detail ?? '', /access_denied/);
});

test('what Claude Code printed keeps the characters that came in two parts', async () => {
  const err = await failure(`
if (args[0] === 'auth' && args[1] === 'status') { console.log(JSON.stringify({loggedIn: false})); process.exit(0); }
const next = bytes => bytes.length ? process.stderr.write(bytes.subarray(0, 1), () => setImmediate(next, bytes.subarray(1))) : process.exit(1);
next(Buffer.from('Sessão expirada 🎉'));
`);

  assert.match(err.detail ?? '', /Sessão expirada 🎉/);
});

test(
  'cancelling a sign-in stops what Claude Code left running when it ended',
  {skip: process.platform === 'win32' ? 'uses process groups' : false},
  async t => {
    const dir = mkdtempSync(join(tmpdir(), 'loop-claude-left-'));
    const pidFile = join(dir, 'pid');
    // It holds the output open, and says who it is once the process that started it is gone.
    writeFileSync(
      join(dir, 'left.mjs'),
      `import {renameSync, writeFileSync} from 'node:fs';
const parent = Number(process.argv[2]);
const timer = setInterval(() => {
  if (process.ppid === parent) return;
  clearInterval(timer);
  setInterval(() => {}, 1000);
  writeFileSync(${JSON.stringify(`${pidFile}.new`)}, String(process.pid));
  renameSync(${JSON.stringify(`${pidFile}.new`)}, ${JSON.stringify(pidFile)});
}, 10);`,
    );

    const fake = fakeClaude(`
if (args[0] === 'auth' && args[1] === 'status') { console.log(JSON.stringify({loggedIn: false})); process.exit(0); }
const {spawn} = await import('node:child_process');
spawn(process.execPath, [${JSON.stringify(join(dir, 'left.mjs'))}, String(process.pid)], {stdio: 'inherit'}).unref();
process.exit(0);
`);

    const stop = new AbortController();
    const signingIn = claudeSignIn({signal: stop.signal, command: fake.path});

    const until = async (done: () => boolean, what: string) => {
      for (const end = Date.now() + 10_000; !done(); await wait(10))
        assert.ok(Date.now() < end, what);
    };

    let pid = 0;

    const running = () => {
      try {
        return process.kill(pid, 0);
      } catch {
        return false;
      }
    };

    t.after(() => {
      if (pid && running()) process.kill(pid, 'SIGKILL');
      fake.done();
      rmSync(dir, {recursive: true, force: true});
    });

    await until(() => existsSync(pidFile), 'it started');
    pid = Number(readFileSync(pidFile, 'utf8'));
    stop.abort();
    await assert.rejects(signingIn, /canceled/);
    await until(() => !running(), 'it was stopped');
  },
);

test('a login that exits cleanly without a readable status is "incomplete", not a contradiction', async () => {
  const err = await failure(`
if (args[0] === 'auth' && args[1] === 'status') { console.log('not json'); process.exit(0); }
if (args[0] === 'auth' && args[1] === 'login') { console.log('Login successful.'); process.exit(0); }
`);

  assert.equal(err.problem, 'login-incomplete');
  assert.doesNotMatch(err.message, /Login successful/);
  assert.match(err.detail ?? '', /Login successful/);
});

test('an API-key sign-in and an old version get their own problem codes', async () => {
  const apiKey = await failure(`
if (args[0] === 'auth' && args[1] === 'status') { console.log(JSON.stringify({loggedIn: true, authMethod: 'api_key'})); process.exit(0); }
if (args[0] === 'auth' && args[1] === 'login') { process.exit(0); }
`);

  assert.equal(apiKey.problem, 'api-key');
  assert.match(apiKey.detail ?? '', /api_key/);

  const old = await failure('process.exit(0);', {FAKE_VERSION: '2.0.1'});
  assert.equal(old.problem, 'outdated');
  assert.match(old.message, /2\.0\.1 is too old/);
});

test('a login that closes without signing in is "signed-out"', async () => {
  const err = await failure(`
if (args[0] === 'auth' && args[1] === 'status') { console.log(JSON.stringify({loggedIn: false})); process.exit(0); }
if (args[0] === 'auth' && args[1] === 'login') { process.exit(0); }
`);

  assert.equal(err.problem, 'signed-out');
});

test('inspectClaudeCliSession reports a logged-in Claude plan and returns null for signed-out or API-key sessions', async () => {
  const planCli = fakeClaude(`
if (args[0] === 'auth' && args[1] === 'status') {
  console.log(JSON.stringify({loggedIn: true, authMethod: 'claude.ai', email: 'dev@example.com', subscriptionType: 'max'}));
  process.exit(0);
}
process.exit(2);
`);

  const signedOutCli = fakeClaude(`
if (args[0] === 'auth' && args[1] === 'status') {
  console.log(JSON.stringify({loggedIn: false}));
  process.exit(0);
}
process.exit(2);
`);

  const apiKeyCli = fakeClaude(`
if (args[0] === 'auth' && args[1] === 'status') {
  console.log(JSON.stringify({loggedIn: true, authMethod: 'api_key', email: 'dev@example.com'}));
  process.exit(0);
}
process.exit(2);
`);

  try {
    assert.deepEqual(await inspectClaudeCliSession({command: planCli.path}), {
      email: 'dev@example.com',
      plan: 'max',
    });

    assert.equal(
      await inspectClaudeCliSession({command: signedOutCli.path}),
      null,
    );

    assert.equal(
      await inspectClaudeCliSession({command: apiKeyCli.path}),
      null,
    );
  } finally {
    planCli.done();
    signedOutCli.done();
    apiKeyCli.done();
  }
});

test('claudeSignIn accepts a healthy existing session without running auth login', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-claude-healthy-'));
  const logFile = join(dir, 'calls.log');
  const fake = fakeClaude(`
import {appendFileSync} from 'node:fs';
appendFileSync(${JSON.stringify(logFile)}, args.join(' ') + '\\n');
if (args[0] === 'auth' && args[1] === 'status') {
  console.log(JSON.stringify({loggedIn: true, authMethod: 'claude.ai', email: 'ok@example.com', subscriptionType: 'max'}));
  process.exit(0);
}
if (args[0] === '-p') {
  console.log(JSON.stringify({type: 'result', subtype: 'success', is_error: false, result: 'OK'}));
  process.exit(0);
}
if (args[0] === 'auth' && args[1] === 'login') {
  process.exit(99);
}
`);

  try {
    const auth = await claudeSignIn({
      signal: new AbortController().signal,
      command: fake.path,
    });

    assert.equal(auth.email, 'ok@example.com');
    assert.equal(auth.plan, 'max');
  } finally {
    fake.done();
    rmSync(dir, {recursive: true, force: true});
  }
});

test('claudeSignIn falls through to auth login when an existing OAuth session is expired', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-claude-expired-'));
  const stateFile = join(dir, 'logged-in');
  const fake = fakeClaude(`
import {existsSync, writeFileSync} from 'node:fs';
const refreshed = existsSync(${JSON.stringify(stateFile)});
if (args[0] === 'auth' && args[1] === 'status') {
  console.log(JSON.stringify({
    loggedIn: true,
    authMethod: 'claude.ai',
    email: refreshed ? 'fresh@example.com' : 'stale@example.com',
    subscriptionType: 'pro',
  }));
  process.exit(0);
}
if (args[0] === '-p') {
  if (!refreshed) {
    console.log(JSON.stringify({
      type: 'result',
      subtype: 'success',
      is_error: true,
      api_error_status: 401,
      api_error_type: 'authentication_error',
      result: 'Failed to authenticate: OAuth session expired and could not be refreshed',
    }));
    process.exit(1);
  }
  console.log(JSON.stringify({type: 'result', subtype: 'success', is_error: false, result: 'OK'}));
  process.exit(0);
}
if (args[0] === 'auth' && args[1] === 'login') {
  writeFileSync(${JSON.stringify(stateFile)}, '1', 'utf8');
  process.exit(0);
}
`);

  try {
    const auth = await claudeSignIn({
      signal: new AbortController().signal,
      command: fake.path,
    });

    assert.equal(auth.email, 'fresh@example.com');
    assert.equal(auth.plan, 'pro');
  } finally {
    fake.done();
    rmSync(dir, {recursive: true, force: true});
  }
});

test('claudeSignIn rejects with login-failed if the OAuth token is still invalid after auth login', async () => {
  const err = await failure(`
if (args[0] === 'auth' && args[1] === 'status') {
  console.log(JSON.stringify({loggedIn: true, authMethod: 'claude.ai', email: 'bad@example.com', subscriptionType: 'pro'}));
  process.exit(0);
}
if (args[0] === '-p') {
  console.log(JSON.stringify({
    type: 'result',
    subtype: 'success',
    is_error: true,
    api_error_status: 401,
    api_error_type: 'authentication_error',
    result: 'Failed to authenticate. API Error: 401 OAuth access token is invalid.',
  }));
  process.exit(1);
}
if (args[0] === 'auth' && args[1] === 'login') {
  process.exit(0);
}
`);

  assert.equal(err.problem, 'login-failed');
  assert.match(err.detail ?? '', /OAuth access token is invalid/);
});

test('claudeSignIn accepts an existing session when verification hits a transient 429 or 529', async () => {
  const fake = fakeClaude(`
if (args[0] === 'auth' && args[1] === 'status') {
  console.log(JSON.stringify({loggedIn: true, authMethod: 'claude.ai', email: 'busy@example.com', subscriptionType: 'max'}));
  process.exit(0);
}
if (args[0] === '-p') {
  console.log(JSON.stringify({
    type: 'result',
    subtype: 'success',
    is_error: true,
    api_error_status: 429,
    result: 'Rate limit exceeded',
  }));
  process.exit(1);
}
if (args[0] === 'auth' && args[1] === 'login') {
  process.exit(99);
}
`);

  try {
    const auth = await claudeSignIn({
      signal: new AbortController().signal,
      command: fake.path,
    });

    assert.equal(auth.email, 'busy@example.com');
  } finally {
    fake.done();
  }
});

test('claudeSignIn cancels cleanly if aborted during existing session verification', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-claude-verify-abort-'));
  const marker = join(dir, 'verifying');
  const fake = fakeClaude(`
import {writeFileSync} from 'node:fs';
if (args[0] === 'auth' && args[1] === 'status') {
  console.log(JSON.stringify({loggedIn: true, authMethod: 'claude.ai', email: 'slow@example.com', subscriptionType: 'pro'}));
  process.exit(0);
}
if (args[0] === '-p') {
  writeFileSync(${JSON.stringify(marker)}, '1', 'utf8');
  setInterval(() => {}, 1000);
}
if (args[0] === 'auth' && args[1] === 'login') {
  process.exit(99);
}
`);

  try {
    const controller = new AbortController();
    const pending = claudeSignIn({
      signal: controller.signal,
      command: fake.path,
    });

    const deadline = Date.now() + 5_000;

    while (Date.now() < deadline) {
      try {
        await import('node:fs/promises').then(fs => fs.access(marker));
        break;
      } catch {
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    }

    controller.abort();
    await assert.rejects(() => pending, /canceled/i);
  } finally {
    fake.done();
    rmSync(dir, {recursive: true, force: true});
  }
});

test('claudeSignIn handles multi-line stdout and 404 model_not_found during verification', async () => {
  const multilineCli = fakeClaude(`
if (args[0] === 'auth' && args[1] === 'status') {
  console.log(JSON.stringify({loggedIn: true, authMethod: 'claude.ai', email: 'multi@example.com', subscriptionType: 'pro'}));
  process.exit(0);
}
if (args[0] === '-p') {
  console.log('Warning: non-json preamble');
  console.log(JSON.stringify({type: 'result', subtype: 'success', is_error: false, result: 'OK'}));
  process.exit(0);
}
if (args[0] === 'auth' && args[1] === 'login') {
  process.exit(99);
}
`);

  const modelNotFoundCli = fakeClaude(`
if (args[0] === 'auth' && args[1] === 'status') {
  console.log(JSON.stringify({loggedIn: true, authMethod: 'claude.ai', email: 'alias@example.com', subscriptionType: 'max'}));
  process.exit(0);
}
if (args[0] === '-p') {
  console.log(JSON.stringify({type: 'result', subtype: 'success', is_error: true, api_error_status: 404, result: 'model_not_found'}));
  process.exit(1);
}
if (args[0] === 'auth' && args[1] === 'login') {
  process.exit(99);
}
`);

  try {
    const a = await claudeSignIn({
      signal: new AbortController().signal,
      command: multilineCli.path,
    });

    assert.equal(a.email, 'multi@example.com');

    const b = await claudeSignIn({
      signal: new AbortController().signal,
      command: modelNotFoundCli.path,
    });

    assert.equal(b.email, 'alias@example.com');
  } finally {
    multilineCli.done();
    modelNotFoundCli.done();
  }
});

test('claudeSignIn with previous (reconnect) skips pre-check, runs auth login, and verifies the new session', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-claude-reconnect-'));
  const loggedInFile = join(dir, 'reconnected');
  const fake = fakeClaude(`
import {existsSync, writeFileSync} from 'node:fs';
const reconnected = existsSync(${JSON.stringify(loggedInFile)});
if (args[0] === 'auth' && args[1] === 'status') {
  if (!reconnected) process.exit(99);
  console.log(JSON.stringify({loggedIn: true, authMethod: 'claude.ai', email: 'new@example.com', subscriptionType: 'max'}));
  process.exit(0);
}
if (args[0] === 'auth' && args[1] === 'login') {
  writeFileSync(${JSON.stringify(loggedInFile)}, '1', 'utf8');
  process.exit(0);
}
if (args[0] === '-p') {
  if (!reconnected) process.exit(99);
  console.log(JSON.stringify({type: 'result', subtype: 'success', is_error: false, result: 'OK'}));
  process.exit(0);
}
`);

  try {
    const auth = await claudeSignIn({
      signal: new AbortController().signal,
      command: fake.path,
      previous: {
        type: 'claude_cli',
        accountId: 'old-account',
        email: 'old@example.com',
      },
    });

    assert.equal(auth.email, 'new@example.com');
    assert.equal(auth.plan, 'max');
  } finally {
    fake.done();
    rmSync(dir, {recursive: true, force: true});
  }
});

test('claudeSignIn reports a retryable error instead of forcing login when pre-check verification is inconclusive', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-claude-inconclusive-'));
  const loginCalledFile = join(dir, 'login-called');
  const fake = fakeClaude(`
import {writeFileSync} from 'node:fs';
if (args[0] === 'auth' && args[1] === 'status') {
  console.log(JSON.stringify({loggedIn: true, authMethod: 'claude.ai', email: 'valid@example.com', subscriptionType: 'pro'}));
  process.exit(0);
}
if (args[0] === 'auth' && args[1] === 'login') {
  writeFileSync(${JSON.stringify(loginCalledFile)}, '1', 'utf8');
  process.exit(0);
}
if (args[0] === '-p') {
  console.error('ETIMEDOUT: connect timed out');
  process.exit(1);
}
`);

  try {
    await assert.rejects(
      () =>
        claudeSignIn({
          signal: new AbortController().signal,
          command: fake.path,
        }),
      error => {
        assert.ok(error instanceof ClaudeCliError);
        assert.equal(error.code, 'claude-cli.login-failed');
        assert.match(error.message, /could not verify/i);

        return true;
      },
    );

    assert.equal(existsSync(loginCalledFile), false);
  } finally {
    fake.done();
    rmSync(dir, {recursive: true, force: true});
  }
});

test('claudeSignIn reports a retryable error when post-login verification is inconclusive', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-claude-post-inconclusive-'));
  const loggedInFile = join(dir, 'logged-in');
  const fake = fakeClaude(`
import {existsSync, writeFileSync} from 'node:fs';
const loggedIn = existsSync(${JSON.stringify(loggedInFile)});
if (args[0] === 'auth' && args[1] === 'status') {
  console.log(JSON.stringify(loggedIn ? {loggedIn: true, authMethod: 'claude.ai', email: 'fresh@example.com', subscriptionType: 'pro'} : {loggedIn: false}));
  process.exit(0);
}
if (args[0] === 'auth' && args[1] === 'login') {
  writeFileSync(${JSON.stringify(loggedInFile)}, '1', 'utf8');
  process.exit(0);
}
if (args[0] === '-p') {
  console.error('ECONNRESET');
  process.exit(1);
}
`);

  try {
    await assert.rejects(
      () =>
        claudeSignIn({
          signal: new AbortController().signal,
          command: fake.path,
        }),
      error => {
        assert.ok(error instanceof ClaudeCliError);
        assert.equal(error.code, 'claude-cli.login-failed');
        assert.match(error.message, /could not verify/i);
        assert.doesNotMatch(error.message, /rejected/i);

        return true;
      },
    );
  } finally {
    fake.done();
    rmSync(dir, {recursive: true, force: true});
  }
});

test('claudeSignIn closes child stdin during verification so CLIs waiting on EOF do not hang', async () => {
  const fake = fakeClaude(`
if (args[0] === 'auth' && args[1] === 'status') {
  console.log(JSON.stringify({loggedIn: true, authMethod: 'claude.ai', email: 'eof@example.com', subscriptionType: 'pro'}));
  process.exit(0);
}
if (args[0] === '-p') {
  process.stdin.resume();
  process.stdin.on('end', () => {
    console.log(JSON.stringify({type: 'result', subtype: 'success', is_error: false, result: 'OK'}));
    process.exit(0);
  });
}
`);

  try {
    const auth = await claudeSignIn({
      signal: new AbortController().signal,
      command: fake.path,
    });

    assert.equal(auth.email, 'eof@example.com');
  } finally {
    fake.done();
  }
});
