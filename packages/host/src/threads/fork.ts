import {type CoreEvent, isSteered} from '@n8n-werk/protocol';

import type {History, ThreadData} from '../stores/workspace-store';

/**
 * A thread's conversation cut after its first `turns` turns, for a new thread with id `forkId` to continue from.
 * Events are renamed to the new thread, so its transcript and attachments resolve there.
 */
export function forkThreadData(
  data: ThreadData,
  turns: number,
  forkId: string,
): ThreadData {
  if (!Number.isInteger(turns) || turns < 1)
    throw new Error('Pick a message to fork from.');

  return {
    events: forkEvents(data.events, turns, forkId),
    history: forkHistory(data.history, data.events, turns),
  };
}

/**
 * A thread's conversation cut in place to its first `turns` finished turns (0 drops everything so the first message
 * can be edited and resent). Keeps the thread's own session id.
 */
export function rewindThreadData(data: ThreadData, turns: number): ThreadData {
  if (!Number.isInteger(turns) || turns < 0)
    throw new Error('Pick a message to rewind to.');
  if (turns === 0) return {events: [], history: []};

  let finished = 0;
  const end = data.events.findIndex(
    e => e.type === 'turn.finished' && ++finished === turns,
  );

  if (end === -1) throw new Error("That message hasn't finished yet.");

  return {
    events: data.events.slice(0, end + 1).map(e => structuredClone(e)),
    history: forkHistory(data.history, data.events, turns),
  };
}

function forkEvents(
  events: readonly CoreEvent[],
  turns: number,
  forkId: string,
): CoreEvent[] {
  let finished = 0;
  const end = events.findIndex(
    e => e.type === 'turn.finished' && ++finished === turns,
  );

  if (end === -1) throw new Error("That message hasn't finished yet.");

  const sliced: CoreEvent[] = events
    .slice(0, end + 1)
    .map(e => ({...structuredClone(e), sessionId: forkId}));

  // A fork has no live script or approval handler from the source thread, so any unresolved approval copied into the
  // fork snapshot (such as an open background-script card) is closed before seeding and persisting it.
  const resolved = new Set(
    sliced
      .filter(
        (e): e is Extract<CoreEvent, {type: 'approval.resolved'}> =>
          e.type === 'approval.resolved',
      )
      .map(e => e.requestId),
  );

  const openRequests = sliced.filter(
    (e): e is Extract<CoreEvent, {type: 'approval.request'}> =>
      e.type === 'approval.request' && !resolved.has(e.requestId),
  );

  let nextSeq = (sliced.at(-1)?.seq ?? -1) + 1;

  for (const req of openRequests) {
    sliced.push({
      type: 'approval.resolved',
      sessionId: forkId,
      seq: nextSeq++,
      requestId: req.requestId,
      approved: false,
    });
  }

  return sliced;
}

/**
 * Each turn starts with exactly one user message, so the history is cut before the next turn's. Messages the user steered
 * a turn with belong to that turn.
 */
function forkHistory(
  history: History,
  events: readonly CoreEvent[],
  turns: number,
): History {
  const userIndexes = history.flatMap((m, i) =>
    m.role === 'user' && !isSteered(m) ? [i] : [],
  );

  const started = events.filter(e => e.type === 'turn.started').length;
  // A turn that failed before its message reached the model leaves no user message, so turns can't be matched up.
  if (userIndexes.length !== started)
    throw new Error("This thread's history can't be matched to its messages.");
  const end = userIndexes[turns] ?? history.length;

  return structuredClone(history.slice(0, end));
}
