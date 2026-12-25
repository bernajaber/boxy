import {randomUUID} from 'node:crypto';
import {createInterface} from 'node:readline/promises';

import type {HostClient} from '@n8n-werk/host';
import {describeProposal} from '@n8n-werk/protocol';

import type {CliOptions} from '../args.ts';
import {askCard} from '../host/cards.ts';
import type {Note} from '../host/notify.ts';
import {remoteSignInHint} from '../host/oauth.ts';
import {ensureProject} from '../host/project.ts';
import {
  type CardEvent,
  cancelTurn,
  followTurn,
  HOST_LOST,
} from '../host/turn.ts';
import {createRenderer, lastTurns} from '../render.ts';

export interface ChatIo {
  input: NodeJS.ReadableStream;
  output: NodeJS.WritableStream;
  /** `boxy resume <id>`: carry on this thread instead of starting one. */
  threadId?: string;
  /** The host's data folder, to say where pages the agent shows are saved. */
  dataDir?: string;
  env?: NodeJS.ProcessEnv;
  /** Tells the user a card waits on them or a long turn finished, as the app's notifications do. */
  notify?: (note: Note) => void;
}

const HELP = `Type a message and press Enter. Ctrl-C stops the agent; Ctrl-C twice, Ctrl-D or /exit quits.
  /memory   review memory changes waiting for your OK
  /exit     quit
`;

/** The turns of history shown when a thread is resumed. */
const HISTORY_TURNS = 3;

/** How long a turn runs before its end is worth a notification: the user may have looked away. */
const NOTIFY_AFTER_MS = 15_000;

/**
 * `boxy` and `boxy resume <id>`: a prompt in the terminal, sending each message to the thread (the first one starts
 * it) and streaming what the agent does. Cards (approvals, `ask_user` questions, MCP and memory changes) are answered
 * at the prompt; a sign-in page an MCP server needs is printed to open.
 */
export async function chat(
  client: HostClient,
  options: CliOptions,
  io: ChatIo,
): Promise<number> {
  const write = (text: string) => void io.output.write(text);
  const render = createRenderer(write, {
    ...(io.dataDir && {dataDir: io.dataDir}),
  });

  const rl = createInterface({
    input: io.input,
    output: io.output,
    terminal: (io.input as {isTTY?: boolean}).isTTY === true,
  });

  let threadId = io.threadId;
  let projectId: string;

  if (threadId) {
    const id = threadId;
    const thread = (await client.invoke('getWorkspace')).threads.find(
      t => t.id === id,
    );

    if (!thread) throw new Error(`No thread ${id}.`);
    projectId = thread.projectId;
    write(`Resuming "${thread.title}"\n`);
    const {events} = await client.invoke('threadEventsSince', id, -1);
    for (const event of lastTurns(events, HISTORY_TURNS)) render.event(event);
    render.breakLine();
  } else {
    const project = await ensureProject(client, options.cwd);
    projectId = project.id;
    write(`Boxy in ${project.name}. /help for help.\n`);
  }

  let closed = false;
  let lost = false;
  let over = false;
  let running: {cancel(): void} | undefined;
  let question: AbortController | undefined;
  let interrupted = false;

  rl.on('close', () => {
    closed = true;
    question?.abort();
  });

  void client.closed.then(() => {
    if (over) return;
    lost = true;
    render.breakLine();
    write(`Error: ${HOST_LOST}\n`);
    rl.close();
  });

  // The first Ctrl-C stops the agent (or clears the prompt); a second one quits.
  rl.on('SIGINT', () => {
    if (interrupted) {
      rl.close();

      return;
    }

    interrupted = true;
    render.breakLine();
    write(
      running
        ? '(stopping; Ctrl-C again to quit)\n'
        : '(Ctrl-C again or /exit to quit)\n',
    );

    running?.cancel();
    question?.abort();
  });

  /** One line from the user; null once they quit or `cancel` fires. */
  const ask = async (
    prompt: string,
    cancel?: AbortSignal,
  ): Promise<string | null> => {
    if (closed) return null;
    const controller = new AbortController();
    question = controller;
    const onCancel = () => controller.abort();
    cancel?.addEventListener('abort', onCancel, {once: true});

    try {
      return await rl.question(prompt, {signal: controller.signal});
    } catch {
      return null;
    } finally {
      cancel?.removeEventListener('abort', onCancel);
      if (question === controller) question = undefined;
    }
  };

  // An MCP server waiting on its sign-in page: the app opens it; here the user does.
  const shown = new Set<string>();
  const offMcp = client.on('mcpChanged', async () => {
    const view = await client
      .invoke('mcp', {type: 'mcp.list'})
      .catch(() => null);

    for (const server of view?.servers ?? []) {
      const url = server.authorizationUrl;
      if (server.state !== 'authorizing' || !url || shown.has(url)) continue;
      shown.add(url);
      render.breakLine();
      write(`Open this page to sign in to ${server.name}:\n  ${url}\n`);
      const hint = remoteSignInHint(url, io.env);
      if (hint) write(hint);
    }
  });

  // Cards answered elsewhere (the app) stop waiting here.
  const resolved = new Map<string, AbortController>();

  const answer = async (card: CardEvent) => {
    const gone = new AbortController();
    resolved.set(card.requestId, gone);
    render.breakLine();
    io.notify?.({
      title:
        card.action.kind === 'question'
          ? 'Boxy has a question'
          : 'Boxy needs your OK',
      body: 'Answer in the terminal.',
    });

    try {
      const proposal =
        card.action.kind === 'app' ? card.action.proposal : undefined;

      // The secrets a server needs are saved before it's added, as the app's card does.
      if (proposal?.domain === 'mcp')
        for (const name of proposal.missingSecrets ?? []) {
          const value = await ask(`  ${name}: `, gone.signal);
          if (value === null) return null;
          if (value.trim())
            await client.invoke('mcp', {
              type: 'mcp.setSecret',
              name,
              value: value.trim(),
            });
        }

      return await askCard(card, line => ask(line, gone.signal), write);
    } finally {
      resolved.delete(card.requestId);
    }
  };

  const send = async (text: string) => {
    const id = threadId ?? randomUUID();
    interrupted = false;
    running = {cancel: () => cancelTurn(client, id)};

    const turn = followTurn(client, id, {
      onEvent(event) {
        if (event.type === 'approval.resolved')
          resolved.get(event.requestId)?.abort();
        if (event.type !== 'turn.started') render.event(event);
      },
      answer,
    });

    const first = !threadId;

    try {
      if (threadId) {
        const started = await client.invoke('messageThread', id, {
          text,
          attachments: [],
        });

        // Stopped before a turn started, so none will finish.
        if (!started) {
          running = undefined;

          return turn.stop();
        }
      } else {
        await client.invoke('startThread', {
          projectId,
          id,
          text,
          attachments: [],
          ...(options.model && {model: options.model}),
          ...(options.effort && {effort: options.effort}),
          ...(options.policy && {policy: options.policy}),
          ...(options.contextLimit && {contextLimit: options.contextLimit}),
        });

        threadId = id;
      }
    } catch (err) {
      turn.stop();
      throw err;
    }

    const startedAt = Date.now();

    try {
      const finished = await turn.done;
      // Taking back its only message deleted the thread; the next message starts another.
      if (first && finished.withdrawn) threadId = undefined;

      if (Date.now() - startedAt >= NOTIFY_AFTER_MS)
        io.notify?.({
          title:
            finished.status === 'completed'
              ? 'Boxy finished'
              : `Boxy stopped (${finished.status})`,
          body: text.slice(0, 120),
        });
    } finally {
      running = undefined;
    }
  };

  const reviewMemory = async () => {
    const proposals = await client.invoke('memoryProposals');
    const pending = proposals.filter(p => p.status === 'pending');
    if (!pending.length) write('Nothing waiting.\n');

    for (const p of pending) {
      write(`\n! ${describeProposal({domain: 'memory', ...p})}\n`);
      if (p.reason) write(`  ${p.reason}\n`);
      const line = await ask('  Keep it? [y]es / [n]o / Enter to leave it ');
      if (line === null) return;
      if (/^y/i.test(line.trim())) await client.invoke('memoryApprove', p.id);
      else if (/^n/i.test(line.trim()))
        await client.invoke('memoryReject', p.id);
    }
  };

  try {
    while (!closed) {
      const line = await ask('› ');

      if (line === null) {
        if (closed) break;
        continue;
      }

      interrupted = false;
      const text = line.trim();
      if (!text) continue;
      if (text === '/exit' || text === '/quit') break;

      try {
        if (text === '/help') write(HELP);
        else if (text === '/memory') await reviewMemory();
        else await send(text);
      } catch (err) {
        if (lost) break;
        render.breakLine();
        write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
      }
    }
  } finally {
    over = true;
    offMcp();
    rl.close();
  }

  return lost ? 1 : 0;
}
