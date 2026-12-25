import {type Schedule, nextRunAt} from '@n8n-werk/protocol/host-api/schedule';

/** What a scheduled routine needs for the timing shared by bots' routines and threads' own schedules. */
export interface Timed {
  schedule: Schedule;
  enabled: boolean;
  nextRunAt: number | null;
  lastRunAt: number | null;
}

/** Whether it should run now: on, with a next run at or before `now`. */
export function isDue(r: Timed, now: number): boolean {
  return r.enabled && r.nextRunAt !== null && r.nextRunAt <= now;
}

/**
 * Its next run when saved: kept when it was already pending on the same schedule, else worked out from `now`. A
 * one-off whose time has passed has none, so it's saved off.
 */
export function plannedRun(
  schedule: Schedule,
  enabled: boolean,
  had: Timed | undefined,
  now: number,
): {enabled: boolean; nextRunAt: number | null} {
  const same =
    had !== undefined &&
    JSON.stringify(had.schedule) === JSON.stringify(schedule);

  const next = enabled
    ? same && had.enabled && had.nextRunAt !== null
      ? had.nextRunAt
      : nextRunAt(schedule, now)
    : null;

  return {enabled: enabled && next !== null, nextRunAt: next};
}

/**
 * Marks a routine as run at `now`: its next run is the one after. Returns `'remove'` for a one-off, which is done once
 * it runs.
 */
export function advanceAfterRun(r: Timed, now: number): 'remove' | 'kept' {
  if (r.schedule.kind === 'once') return 'remove';
  if (r.enabled) r.nextRunAt = nextRunAt(r.schedule, now);
  r.lastRunAt = now;

  return 'kept';
}
