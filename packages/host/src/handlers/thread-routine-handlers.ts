import type {AppContext} from '../app-context';
import type {Handlers} from '../dispatcher';

type ThreadRoutineHandlers = Pick<
  Handlers,
  | 'listThreadRoutines'
  | 'saveThreadRoutine'
  | 'removeThreadRoutine'
  | 'runThreadRoutine'
>;

/** A thread's own schedules, for the clock in its header and its Schedules panel: list, add, cancel or run one now. */
export function threadRoutineHandlers(
  ctx: Pick<AppContext, 'threadRoutines' | 'telemetry' | 'store' | 'bots'>,
): ThreadRoutineHandlers {
  return {
    listThreadRoutines: threadId => ctx.threadRoutines.list(threadId),
    saveThreadRoutine: (threadId, input) => {
      const t = ctx.store.thread(threadId);
      if (!t) throw new Error('Thread not found.');
      if (ctx.bots.ofThread(threadId))
        throw new Error(
          "This is a bot's conversation: its schedules are its routines. Change them in the bot's settings.",
        );
      if (t.archivedAt)
        throw new Error(
          'This thread is archived, so its schedules are paused. Unarchive it first.',
        );

      return ctx.threadRoutines.save(threadId, {
        prompt: input.prompt,
        schedule: input.schedule,
      });
    },
    removeThreadRoutine: (threadId, id) => {
      ctx.threadRoutines.remove(threadId, id);
    },
    runThreadRoutine: (threadId, id) => {
      ctx.telemetry.track('routine_triggered', {trigger_type: 'schedule'});

      return ctx.threadRoutines.runNow(threadId, id);
    },
  };
}
