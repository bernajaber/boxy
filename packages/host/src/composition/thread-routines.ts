import type {AppContext} from '../app-context';
import {ThreadRoutines} from '../threads/thread-routines';

/** Threads' own schedules, delivered into their thread like a bot's routine. Started by the caller. */
export function composeThreadRoutines(
  ctx: AppContext,
): Promise<ThreadRoutines> {
  return ThreadRoutines.open({
    documents: ctx.storage.documents,
    busy: threadId =>
      ctx.threads.status(threadId) !== 'idle' ||
      ctx.isStartingTurn(threadId) ||
      ctx.gitQueue.covers(threadId),
    contextFull: threadId =>
      ctx.threads.lastTurnStatus(threadId) === 'context-full',
    paused: threadId => Boolean(ctx.store.thread(threadId)?.archivedAt),
    send: async (threadId, message) => {
      await ctx.startTurn(threadId, message);
      if (ctx.attention.markUnread(threadId)) ctx.broadcastWorkspace();
    },
    changed: () => ctx.events.push('threadRoutinesChanged', null),
  });
}
