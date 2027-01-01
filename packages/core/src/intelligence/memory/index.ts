/**
 * Observational memory, after Mastra's (mastra.ai/docs/memory/observational-memory).
 *
 * After each turn of a long thread, an Observer (a model call with its own prompt) reads the observations so far and
 * the messages since, and appends new ones: a dense, dated log of what happened. When the log grows too big, a
 * Reflector rewrites its older part shorter and leaves the newest as written. The log is kept to a small share of the
 * context window, since it is sent with every request after a resume. Beside it the Observer keeps a short working
 * set (the plan as a checklist, the commands that work), replaced when it changes. When the user comes back after the prompt cache has expired, the agent gets the log
 * and the latest messages instead of the whole history, so only that much has to be cached again.
 *
 * A long turn doesn't wait for its end: once the context passes a share of the window, the Observer writes up the turn
 * so far in the background, and the turn continues from that and the steps since, instead of running out of room. When
 * and at what sizes is the model harness's memory policy.
 *
 * The history itself is never cut. Observations and resume points are marks on its messages, saved with them, and
 * `history.*` inside `run_script` gives the agent back anything the log left out.
 *
 * - observer.ts: runs the Observer and the Reflector.
 * - prompts.ts: their prompts, and parsing their replies.
 * - transcript.ts: the history as text, for the Observer and `history.*`.
 * - view.ts: what the model is sent after a resume.
 * - marks.ts: the memory's marks on the history.
 * - files.ts: the files observations rely on, to tell which changed since.
 * - history-tool.ts: backing reader for `history.*`.
 */

export {changedFiles, hashFiles, touchedFiles} from './files.ts';
export {
  latestObservation,
  latestResume,
  withObservation,
  withResume,
  withTime,
} from './marks.ts';
export {memoryLimits, observe} from './observer.ts';
export {OBSERVER_SYSTEM, parseOutput, REFLECTOR_SYSTEM} from './prompts.ts';
export {trackedCall} from './types.ts';
export type {
  MemoryCall,
  MemoryEvent,
  MemoryModel,
  Observation,
  Resume,
} from './types.ts';
export {modelView, resumeFrom} from './view.ts';
