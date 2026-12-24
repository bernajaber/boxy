import {existsSync, mkdirSync, writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';

import {type CliOptions, HELP_TEXT, parseCliArgs} from './args.ts';
import {chat} from './commands/chat.ts';
import {bots, mcp, settings, threads} from './commands/info.ts';
import {login, logout} from './commands/login.ts';
import {runPrint} from './commands/print.ts';
import type {ConnectOptions, HostConnection} from './host/connect.ts';
import {resolveDataDir} from './host/data-dir.ts';
import {terminalNotifier} from './host/notify.ts';
import {createOutputWriter} from './output.ts';

export interface MainIo {
  stdin: NodeJS.ReadableStream & {isTTY?: boolean};
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  env: NodeJS.ProcessEnv;
  cwd: string;
  /** Aborts a `-p` run (Ctrl-C). */
  signal?: AbortSignal;
  /** Test hook: how to reach the host. */
  connect?: (options: ConnectOptions) => Promise<HostConnection>;
}

async function readAll(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];

  for await (const chunk of stream)
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);

  return Buffer.concat(chunks).toString('utf8').trim();
}

/** Someone at the prompt hears what needs them; a `-p` run or a listing tells nobody. */
const notifierFor = (options: CliOptions, io: MainIo) =>
  (options.command === 'chat' || options.command === 'resume') && io.stdin.isTTY
    ? terminalNotifier(io.stdout, io.env)
    : undefined;

/** Boots or attaches to the host; loaded only when needed, so `--help` and `login` don't load the host. */
const connectHost = async (options: ConnectOptions) =>
  (await import('./host/connect.ts')).connectHost(options);

/**
 * Points once per data folder to the JSONL sessions `loop` kept before it ran on the host
 * (`~/.n8n-loop/cli/sessions`): they aren't threads, so `werk threads` and the app don't list them.
 */
function noticeOldSessions(dataDir: string, err: (text: string) => void): void {
  const old = join(homedir(), '.n8n-loop', 'cli', 'sessions');
  const told = join(dataDir, 'cli-old-sessions-noticed');
  if (!existsSync(old) || existsSync(told)) return;

  err(`werk: older CLI sessions are in ${old}; they weren't imported.\n`);

  try {
    mkdirSync(dataDir, {recursive: true});
    writeFileSync(told, '');
  } catch {
    // Told again next time.
  }
}

declare const __WERK_VERSION__: string | undefined;

/** The release this `werk` ships with, the desktop app's version, which scripts/build.mjs injects; `dev` from source. */
const VERSION = typeof __WERK_VERSION__ === 'string' ? __WERK_VERSION__ : 'dev';

/** Runs `werk` with `argv` (without node and the script); resolves to the exit code. */
export async function main(
  argv: readonly string[],
  io: MainIo,
): Promise<number> {
  let options: CliOptions;

  try {
    options = parseCliArgs(argv, io.env, io.cwd);
  } catch (error) {
    // Even malformed invocations can request a machine-readable result.
    const flag = argv.findLastIndex(
      arg => arg === '--output' || arg.startsWith('--output='),
    );

    const format =
      argv[flag]?.split('=')[1] ?? (flag >= 0 ? argv[flag + 1] : undefined);

    return setupError(io, format, error);
  }

  const out = (text: string) => void io.stdout.write(text);
  const err = (text: string) => void io.stderr.write(text);

  if (options.help) {
    out(HELP_TEXT);

    return 0;
  }

  if (options.version) {
    out(`${VERSION}\n`);

    return 0;
  }

  const dataDir = () =>
    resolveDataDir({flag: options.dataDir, env: io.env, cwd: io.cwd});

  const loginTarget =
    options.command === 'login' ? options.args[0]?.toLowerCase() : undefined;

  if (options.command === 'login' && !loginTarget)
    return login(dataDir(), options.server, {write: out, env: io.env});

  if (
    options.command === 'login' &&
    loginTarget !== 'claude' &&
    loginTarget !== 'anthropic' &&
    loginTarget !== 'chatgpt' &&
    loginTarget !== 'openai'
  ) {
    throw new Error(
      `Unknown login target "${options.args[0]}". Usage: werk login [claude|chatgpt] [--server <url>]`,
    );
  }

  if (options.command === 'logout') return logout(dataDir(), {write: out});

  // Piped in with no prompt: the prompt is what was piped, as `-p` reads it.
  if (options.command === 'chat' && !io.stdin.isTTY) {
    options.command = 'run';
    options.prompt = await readAll(io.stdin);
  }

  if (options.command === 'run' && !options.prompt?.trim())
    return setupError(
      io,
      options.output,
      'No prompt provided. Pass -p "<prompt>" or pipe a prompt on stdin.',
    );

  if (
    options.command !== 'run' &&
    (options.oneShot ||
      options.maxSteps ||
      options.exportSession ||
      options.usageFile)
  )
    return setupError(
      io,
      options.output,
      'Run options require -p or a piped prompt.',
    );

  if (!options.ephemeral) noticeOldSessions(dataDir(), err);
  const notify = notifierFor(options, io);
  let connection: HostConnection | undefined;

  try {
    connection = await (io.connect ?? connectHost)({
      ...(options.local &&
        options.oneShot && {loadCatalog: 'on-demand' as const}),
      ...(options.dataDir && {dataDir: options.dataDir}),
      local: options.local,
      ephemeral: options.ephemeral,
      ...(options.ephemeral && {
        reviewProfile: options.reviewProfile,
        mcpConfig: options.mcpConfig,
        skills: options.skills,
        mcpWrites: options.policy === 'yolo',
        signal: io.signal,
        warn: (message: string) => err(`${message}\n`),
      }),
      cwd: io.cwd,
      env: io.env,
      ...(notify && {notify}),
    });

    const {client} = connection;
    const chatIo = {
      input: io.stdin,
      output: io.stdout,
      dataDir: dataDir(),
      env: io.env,
      ...(notify && {notify}),
    };

    switch (options.command) {
      case 'run': {
        const result = await runPrint(client, options, options.prompt ?? '', {
          env: io.env,
          stdout: out,
          stderr: err,
          ...(io.signal && {signal: io.signal}),
        });

        switch (result.status) {
          case 'completed':
            return 0;
          case 'step-limit':
          case 'context-full':
            return 3;
          case 'cancelled':
          case 'interrupted':
            return 130;
          default:
            return 1;
        }
      }

      case 'chat':
        return await chat(client, options, chatIo);

      case 'resume': {
        const threadId = options.args[0];
        if (!threadId) throw new Error('Usage: werk resume <thread id>');

        return await chat(client, options, {...chatIo, threadId});
      }

      case 'threads':
        return await threads(client, options, out);
      case 'bots':
        return await bots(client, options, out);
      case 'mcp':
        return await mcp(client, options, out, io.env);

      case 'login': {
        const provider =
          loginTarget === 'claude' || loginTarget === 'anthropic'
            ? 'anthropic'
            : 'openai';

        const authKind =
          provider === 'anthropic'
            ? 'claude-subscription'
            : 'chatgpt-subscription';

        const before = await client.invoke('getSettings');
        const existing = before.credentials.find(
          c => c.providerId === provider && c.authKind === authKind,
        );

        out(
          `Signing in to ${provider === 'anthropic' ? 'Claude' : 'ChatGPT'} subscription…\n`,
        );

        const updated = await client.invoke(
          'signInSubscription',
          provider,
          existing?.id,
        );

        const saved = updated.credentials.find(
          c => c.providerId === provider && c.authKind === authKind,
        );

        const who = saved?.accountEmail
          ? ` as ${saved.accountEmail}${saved.accountPlan ? ` (${saved.accountPlan})` : ''}`
          : '';

        out(
          `Connected ${provider === 'anthropic' ? 'Claude' : 'ChatGPT'} subscription${who}.\n`,
        );

        return 0;
      }

      case 'settings':
        return await settings(client, options, out);
      default:
        throw new Error(`Unsupported command: ${options.command}`);
    }
  } catch (error) {
    if (options.command !== 'run') throw error;

    return setupError(io, options.output, error);
  } finally {
    await connection?.close();
  }
}

function setupError(
  io: MainIo,
  format: string | undefined,
  error: unknown,
): number {
  const writer = createOutputWriter(
    format === 'json' || format === 'stream-json' ? format : 'text',
    chunk => io.stdout.write(chunk),
    chunk => io.stderr.write(chunk),
  );

  writer.finish({
    sessionId: null,
    model: null,
    status: io.signal?.aborted ? 'cancelled' : 'invalid-config',
    text: '',
    artifacts: {},
    usage: {inputTokens: 0, outputTokens: 0},
    durationMs: 0,
    error: error instanceof Error ? error.message : String(error),
  });

  return io.signal?.aborted ? 130 : 2;
}
