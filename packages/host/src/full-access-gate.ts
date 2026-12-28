import type {Middleware} from '@n8n-werk/core';
import type {ApprovalPolicy} from '@n8n-werk/protocol';

import type {AppContext} from './app-context';
import {botForThread} from './composition/bots';

type BotWorkContext = Pick<AppContext, 'bots' | 'store'> & {
  threads: Pick<AppContext['threads'], 'cachedEvents'>;
};

/**
 * Whether a thread is doing a bot's work: it's the bot's own, a bot's work led to it, or its current turn is a task a
 * bot sent. A resumed turn carries on what came before it, and a schedule may have been set during a bot's task. Board
 * turns count too: stages follow each other with nobody watching, and bots move cards and give feedback there.
 */
export function isBotWork(ctx: BotWorkContext, threadId: string): boolean {
  const thread = ctx.store.thread(threadId);
  if (!thread) return false;

  if (
    thread.fromBot ||
    botForThread(ctx, thread.workspaceId, threadId) ||
    (thread.startedBy && ctx.bots.ofThread(thread.startedBy))
  )
    return true;

  const intents = ctx.threads
    .cachedEvents(threadId)
    .flatMap(e => (e.type === 'turn.started' ? [e.intent?.kind] : []));

  const current = intents.findLast(kind => kind !== 'resume');

  return (
    current === 'task' ||
    current === 'board' ||
    (current === 'routine' && intents.includes('task'))
  );
}

/** Whether Full access ("yolo") lets a thread skip cards: only the user's own work, as a bot's may run unwatched. */
export function skipsCards(
  ctx: BotWorkContext,
  threadId: string,
  policy: ApprovalPolicy | undefined,
): boolean {
  return policy === 'yolo' && !isBotWork(ctx, threadId);
}

/**
 * Lets threads with Full access ("yolo") change Boxy itself without a card, unless the card needs something only
 * the user can give. A bot's work may run while nobody watches, so it keeps asking.
 */
export function fullAccessGate(
  ctx: BotWorkContext,
  threadId: string,
): Middleware {
  return {
    name: 'full-access',
    gate: (call, gate) =>
      gate?.action.kind === 'app' &&
      gate.decision === 'ask' &&
      !gate.needsUser &&
      skipsCards(ctx, threadId, call.policy)
        ? {...gate, decision: 'allow'}
        : gate,
  };
}
