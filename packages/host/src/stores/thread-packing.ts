/**
 * How a thread's history is written to disk, smaller than it's held in memory. Two marks under `providerOptions.rokura`
 * repeat a lot: each user message's `context` (mostly the same sections as the message before), and each observation's
 * `observations` log (mostly the previous log with a little added). On disk, a context section that matches the previous
 * one is left out and named in `contextSame`, and a log is stored as what changed from the previous one, in
 * `observationsDelta`. Reading rebuilds the full messages, and files written before this read as they are.
 */

type Json = Record<string, unknown>;

/** The previous log, with `keep` characters from its start and `tail` from its end around `mid`. */
interface Delta {
  keep: number;
  tail: number;
  mid: string;
}

const rokuraOf = (m: unknown): Json | undefined => {
  const options = (m as {providerOptions?: {rokura?: unknown}} | null)
    ?.providerOptions;

  const r = options?.rokura;

  return r && typeof r === 'object' ? (r as Json) : undefined;
};

const withRokura = (m: unknown, rokura: Json): unknown => {
  const msg = m as Json & {providerOptions: Json};

  return {...msg, providerOptions: {...msg.providerOptions, rokura}};
};

function delta(prev: string, next: string): Delta {
  const max = Math.min(prev.length, next.length);
  let keep = 0;
  while (keep < max && prev.charCodeAt(keep) === next.charCodeAt(keep)) keep++;
  let tail = 0;

  while (
    tail < max - keep &&
    prev.charCodeAt(prev.length - 1 - tail) ===
      next.charCodeAt(next.length - 1 - tail)
  )
    tail++;

  return {keep, tail, mid: next.slice(keep, next.length - tail)};
}

const apply = (prev: string, d: Delta) =>
  prev.slice(0, d.keep) + d.mid + prev.slice(prev.length - d.tail);

function packHistoryWithState(
  history: readonly unknown[],
  initialContext: Json | undefined,
  initialLog: string | undefined,
): unknown[] {
  let context = initialContext;
  let log = initialLog;

  return history.map(m => {
    const rokura = rokuraOf(m);
    if (!rokura) return m;
    let out: Json = rokura;
    const ctx = rokura.context;

    if (ctx && typeof ctx === 'object') {
      const state = ctx as Json;
      const same = Object.keys(state).filter(
        k => context && k in context && context[k] === state[k],
      );

      if (same.length) {
        const changed = Object.fromEntries(
          Object.entries(state).filter(([k]) => !same.includes(k)),
        );

        out = {...out, context: changed, contextSame: same};
      }

      context = state;
    }

    const obs = rokura.observation as Json | undefined;

    if (obs && typeof obs.observations === 'string') {
      const text = obs.observations;

      if (log !== undefined) {
        const {observations: _, ...rest} = obs;
        out = {
          ...out,
          observation: {...rest, observationsDelta: delta(log, text)},
        };
      }

      log = text;
    }

    return out === rokura ? m : withRokura(m, out);
  });
}

export function packHistory(history: readonly unknown[]): unknown[] {
  return packHistoryWithState(history, undefined, undefined);
}

/**
 * Packs `history.slice(startIdx)` using the context and observation state established by `history[0..startIdx - 1]`.
 * Produces the exact same output as `packHistory(history).slice(startIdx)` without touching the unchanged prefix.
 */
export function packHistoryFrom(
  history: readonly unknown[],
  startIdx: number,
): unknown[] {
  if (startIdx <= 0) return packHistory(history);
  if (startIdx >= history.length) return [];

  let context: Json | undefined;
  let log: string | undefined;

  for (let i = startIdx - 1; i >= 0; i--) {
    const rokura = rokuraOf(history[i]);
    if (!rokura) continue;

    if (
      context === undefined &&
      rokura.context &&
      typeof rokura.context === 'object'
    ) {
      context = rokura.context as Json;
    }

    if (log === undefined) {
      const obs = rokura.observation as Json | undefined;
      if (obs && typeof obs.observations === 'string') log = obs.observations;
    }

    if (context !== undefined && log !== undefined) break;
  }

  return packHistoryWithState(history.slice(startIdx), context, log);
}

export function unpackHistory<T>(history: readonly T[]): T[] {
  let context: Json | undefined;
  let log: string | undefined;

  return history.map(m => {
    const rokura = rokuraOf(m);
    if (!rokura) return m;
    let out: Json = rokura;

    if (Array.isArray(rokura.contextSame)) {
      const {contextSame, ...rest} = rokura;
      const restored: Json = {};
      // In the order written, so packing again gives the same bytes: a save rewrites every row from the first that differs.
      for (const k of contextSame as string[]) restored[k] = context?.[k];
      Object.assign(restored, rest.context as Json);
      out = {...rest, context: restored};
    }

    if (out.context && typeof out.context === 'object')
      context = out.context as Json;
    const obs = out.observation as Json | undefined;

    if (obs?.observationsDelta && log !== undefined) {
      const {observationsDelta, ...rest} = obs;
      out = {
        ...out,
        observation: {
          ...rest,
          observations: apply(log, observationsDelta as Delta),
        },
      };
    }

    const text = (out.observation as Json | undefined)?.observations;
    if (typeof text === 'string') log = text;

    return out === rokura ? m : (withRokura(m, out) as T);
  });
}
