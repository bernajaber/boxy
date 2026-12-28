import type {CoreEvent, PendingAction} from '@n8n-werk/protocol';

import {WATCH_LIMITS} from './limits';
import type {Detector} from './types';

/**
 * Detectors watch a thread's events for moments worth remembering. They act on what the thread did (a command
 * failed then a variant worked, the user interrupted or stopped the agent or turned down its action), never on how a
 * message is worded. Each keeps its own per-thread state; the watch owns it and calls `reviewed` after a review.
 */

const COMMAND_TOOLS = new Set(['run_command', 'bash', 'shell']);

const program = (cmd: string) => cmd.split(/\s+/)[0];

/** A short, single command: pipelines and long invocations are task-specific, not gotchas. */
const simple = (cmd: string) =>
  cmd.length <= WATCH_LIMITS.maxCommandChars && !/[|;&<>`$]/.test(cmd);

interface FailPassState {
  running: Map<string, string>;
  failed: string[];
}

function recordCommand(s: FailPassState, cmd: string, ok: boolean) {
  if (!ok) {
    s.failed = [...s.failed, cmd].slice(-5);

    return undefined;
  }

  const before = s.failed.findLast(
    f => f !== cmd && program(f) === program(cmd),
  );

  s.failed = s.failed.filter(f => program(f) !== program(cmd));
  if (!before || !simple(cmd) || !simple(before)) return undefined;

  return {
    source: 'fail-pass' as const,
    scope: 'workspace' as const,
    text: `Use \`${cmd}\` rather than \`${before}\`, which fails here.`,
    confidence: 'inferred' as const,
    reason: `\`${before}\` failed, then \`${cmd}\` worked.`,
  };
}

/** A command failed, then a different invocation of the same program worked: a gotcha. Needs no model. */
export const failPass: Detector<FailPassState> = {
  name: 'fail-pass',
  init: () => ({running: new Map(), failed: []}),
  onEvent(event, s) {
    switch (event.type) {
      case 'tool.started': {
        const input = event.input as {command?: unknown} | undefined;
        if (COMMAND_TOOLS.has(event.tool) && typeof input?.command === 'string')
          s.running.set(event.callId, input.command.trim());

        return;
      }

      case 'tool.finished': {
        const cmd = s.running.get(event.callId);
        s.running.delete(event.callId);

        if (cmd) {
          const candidate = recordCommand(s, cmd, event.ok);

          return candidate
            ? {kind: 'candidates', candidates: [candidate]}
            : undefined;
        }

        if (!event.scriptSteps?.length) return;

        const candidates = [];

        for (const step of event.scriptSteps) {
          if (
            !COMMAND_TOOLS.has(step.tool) ||
            (step.status !== 'ok' && step.status !== 'error')
          )
            continue;
          const stepCmd = step.subject.trim();
          if (!stepCmd) continue;
          const candidate = recordCommand(s, stepCmd, step.status === 'ok');
          if (candidate) candidates.push(candidate);
        }

        return candidates.length ? {kind: 'candidates', candidates} : undefined;
      }

      case 'turn.finished':
        s.running.clear();

        return;
    }
  },
};

interface RedirectionState {
  /** Actions awaiting the user's approval, by request. */
  asked: Map<string, PendingAction>;
  /** The last turn was stopped by the user after the agent had started work. */
  stopped: boolean;
}

const describe = (a: PendingAction): string | undefined =>
  a.kind === 'exec'
    ? `run \`${a.command.slice(0, 200)}\``
    : a.kind === 'write'
      ? `write ${a.path}`
      : a.kind === 'mcp'
        ? `call ${a.server}/${a.tool}`
        : a.kind === 'external'
          ? `reach ${a.directory}`
          : // Questions and changes to Boxy itself aren't the agent's work going wrong.
            undefined;

const review = (note: string) =>
  ({
    kind: 'review',
    request: {
      source: 'redirection',
      delayMs: WATCH_LIMITS.redirectionDelayMs,
      note,
    },
  }) as const;

/**
 * The user redirected the agent: interrupted a running turn, stopped one after it had done some work and then said
 * something else, or turned down an action it asked to take. Asks for a prompt review with that moment as its focus.
 */
export const redirection: Detector<RedirectionState> = {
  name: 'redirection',
  init: () => ({asked: new Map(), stopped: false}),
  onEvent(event: CoreEvent, s) {
    switch (event.type) {
      case 'turn.steered':
        return review(
          `The user interrupted the agent mid-turn: "${event.text.slice(0, 300)}"`,
        );

      case 'approval.request':
        s.asked.set(event.requestId, event.action);

        return;

      case 'approval.resolved': {
        const action = s.asked.get(event.requestId);
        s.asked.delete(event.requestId);
        const what = action && !event.approved ? describe(action) : undefined;

        return what
          ? review(`The user declined to let the agent ${what}.`)
          : undefined;
      }

      case 'turn.finished':
        // A withdrawn turn was stopped before the agent did anything: nothing went wrong yet.
        s.stopped = event.status === 'cancelled' && !event.withdrawn;
        s.asked.clear();

        return;

      case 'turn.started':
        if (!s.stopped) return;
        s.stopped = false;
        // Continuing a stopped turn from the app's button is not the user saying something else.
        if (event.intent) return;

        return review(
          `The user stopped the agent, then said: "${event.text.slice(0, 300)}"`,
        );
    }
  },
};

interface IdleState {
  turns: number;
}

/** Enough turns have finished since the last review: look back once the thread goes quiet. */
export const idle: Detector<IdleState> = {
  name: 'idle-review',
  init: () => ({turns: 0}),
  onEvent(event, s) {
    if (event.type !== 'turn.finished' || event.status === 'cancelled') return;
    if (++s.turns < WATCH_LIMITS.reviewTurns) return;

    return {
      kind: 'review',
      request: {source: 'idle-review', delayMs: WATCH_LIMITS.idleMs},
    };
  },
  reviewed: s => {
    s.turns = 0;
  },
};

/** Each detector's state is opaque to the watch, which only hands back what `init` made. */
export const DETECTORS: readonly Detector[] = [failPass, redirection, idle];
