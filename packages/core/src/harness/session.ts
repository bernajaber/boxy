import type {CoreEvent, TurnRuntime} from '@n8n-werk/protocol';

import type {ToolProvider} from '../control/capabilities/providers.ts';
import type {SessionOptions} from '../control/loop/session-options.ts';
import type {MemoryModel} from '../intelligence/memory/types.ts';
import {HARNESS_DEFAULTS} from './defaults.ts';

/** The model a session runs on, ready to call: what `resolveModel` gives plus what the session is told about it. */
export interface HarnessModel {
  model: SessionOptions['model'];
  modelId: string;
  providerOptions?: SessionOptions['providerOptions'];
  modelHarness?: SessionOptions['modelHarness'];
  inputs?: SessionOptions['modelInputs'];
  /** The window the thread may use: the model's, lowered by its cap (see `effectiveContextWindow`). */
  contextWindow?: number;
}

export interface HarnessSessionOptions {
  model: HarnessModel;
  policy: NonNullable<SessionOptions['policy']>;
  limits?: {maxSteps?: number; maxImages?: number};
  /** Observational memory's model, or false to turn memory off; long-term memory is the host's to add. */
  memory: MemoryModel | undefined | false;
  /** The tools the harness and the app give the session; see `harnessTools`. */
  loadTools: () => Promise<ToolProvider>;
  learnedLimits?: SessionOptions['learnedLimits'];
}

/**
 * The session options every Boxy agent runs with, whichever app runs it: the model and its window, the policy, the
 * per-turn limits, observational memory and the tools. Apps spread these and add their own (saving, attachments,
 * permissions, approval cards).
 */
export function harnessSessionOptions(
  o: HarnessSessionOptions,
): Pick<
  SessionOptions,
  | 'model'
  | 'modelId'
  | 'providerOptions'
  | 'modelHarness'
  | 'modelInputs'
  | 'contextWindow'
  | 'policy'
  | 'maxSteps'
  | 'maxImages'
  | 'learnedLimits'
  | 'memory'
  | 'loadTools'
> {
  const {model} = o;

  return {
    model: model.model,
    modelId: model.modelId,
    ...(model.providerOptions && {providerOptions: model.providerOptions}),
    ...(model.modelHarness && {modelHarness: model.modelHarness}),
    ...(model.inputs && {modelInputs: model.inputs}),
    ...(model.contextWindow ? {contextWindow: model.contextWindow} : {}),
    policy: o.policy,
    maxSteps: o.limits?.maxSteps ?? HARNESS_DEFAULTS.maxSteps,
    maxImages: o.limits?.maxImages ?? HARNESS_DEFAULTS.maxImages,
    ...(o.learnedLimits && {learnedLimits: o.learnedLimits}),
    memory: memoryOption(o.memory),
    loadTools: o.loadTools,
  };
}

/** Off, on with the given model, or on with the Session picking (`{}`) when no model could be resolved. */
function memoryOption(
  memory: MemoryModel | undefined | false,
): SessionOptions['memory'] {
  if (memory === false) return false;

  return memory ? {model: memory} : {};
}

/** The stamp the thread's latest turns ran with: the last one recorded, or undefined if none was. */
export function lastTurnRuntime(
  events: readonly CoreEvent[],
): TurnRuntime | undefined {
  const last = events.findLast(e => e.type === 'turn.started' && e.runtime);

  return last?.type === 'turn.started' ? last.runtime : undefined;
}

/** `now`, unless the thread's last stamp already says the same: then nothing needs recording. */
export function changedTurnRuntime(
  now: TurnRuntime,
  events: readonly CoreEvent[],
): TurnRuntime | undefined {
  const last = lastTurnRuntime(events);

  return last && sameRuntime(last, now) ? undefined : now;
}

function sameRuntime(a: TurnRuntime, b: TurnRuntime): boolean {
  return JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));
}

/** Key order doesn't matter: stamps read back from disk may list fields in another order. */
function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (!value || typeof value !== 'object') return value;

  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map(k => [k, sorted((value as Record<string, unknown>)[k])]),
  );
}
