import type {IsolatedProgram} from '@n8n-werk/protocol';

import type {Sandbox} from './sandbox.ts';
import {SCRIPT_PROGRAM} from './script-program.ts';

/** How often the process is asked whether it still answers, and how many times it may not. */
const BEAT_MS = 2_500;
const MISSED_BEATS = 4;

type Helper = (...args: unknown[]) => unknown;

export interface Script {
  /** The body of an async function, in JavaScript or TypeScript. */
  code: string;
  /** What stack traces call it. */
  filename: string;
  /**
   * What the script can call, by global name: functions, and objects of functions. Arguments and results cross as JSON,
   * except that a function passed as an argument arrives as a `ScriptFunction`.
   */
  api: Record<string, object>;
  /** Names that `api.call` knows: `name.tool(args)` in a script is `call(name, 'tool', args)`. */
  namespaces?: readonly string[];
}

/** A function a script passed to a helper: its source, for running somewhere else. */
export interface ScriptFunction {
  function: string;
}

interface Run {
  helpers: Map<string, Helper>;
  /** Calls the script made that are still going. */
  calls: Set<Promise<void>>;
  release: () => void;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
}

/** What the process sends. It runs code the model wrote, so nothing here can be relied on. */
interface Message {
  run?: unknown;
  pong?: unknown;
  /** With `pong`: `state` holds nothing. */
  empty?: unknown;
  done?: unknown;
  value?: unknown;
  error?: {message?: unknown; stack?: unknown};
  call?: unknown;
  name?: unknown;
  args?: unknown;
}

/**
 * Runs scripts the model wrote in a process of their own that can't touch this machine (`Sandbox.isolate`); the helpers
 * a script calls run here, with their own approvals. The process starts with a script and stays as long as its `state`
 * holds something for the next ones. One that stops answering, because a script loops without awaiting, is ended.
 */
export class ScriptProcess {
  private program: IsolatedProgram | undefined;
  private readonly runs = new Map<number, Run>();
  private lastRun = 0;
  private beat: ReturnType<typeof setInterval> | undefined;
  private missed = 0;
  private lost: string | undefined;
  private disposed = false;

  /** Whether a script is running, in the background or not. */
  get running(): boolean {
    return this.runs.size > 0;
  }

  /** Resolves with what the script returns. Aborted, it rejects once the calls the script made have settled. */
  run(
    sandbox: Sandbox,
    script: Script,
    signal?: AbortSignal,
  ): Promise<unknown> {
    return new Promise((resolve, reject) => {
      signal?.throwIfAborted();
      if (this.disposed) throw new Error('Scripts have ended here.');
      const program = (this.program ??= this.start(sandbox));
      const id = ++this.lastRun;
      const calls = new Set<Promise<void>>();

      const stop = () => {
        this.remove(id);
        program.send({stop: id});
        void Promise.all(calls).then(() =>
          reject(new Error('The script was stopped.')),
        );
      };

      signal?.addEventListener('abort', stop, {once: true});
      const helpers = helpersOf(script.api);
      this.runs.set(id, {
        helpers,
        calls,
        release: () => signal?.removeEventListener('abort', stop),
        resolve,
        reject,
      });

      this.watch();
      program.ref();
      program.send({
        run: id,
        code: script.code,
        filename: script.filename,
        helpers: [...helpers.keys()],
        namespaces: script.namespaces ?? [],
      });
    });
  }

  /** Why `state` was lost since this was last asked, if it was. */
  takeLoss(): string | undefined {
    const lost = this.lost;
    this.lost = undefined;

    return lost;
  }

  /** Ends the process, and the scripts still in it. Another script starts a new one. */
  stop(): void {
    if (this.program) this.lose('it was stopped');
  }

  /** Ends the process for good. */
  dispose(): void {
    this.disposed = true;
    this.stop();
  }

  private start(sandbox: Sandbox): IsolatedProgram {
    const program = sandbox.isolate(SCRIPT_PROGRAM, {
      message: message => {
        if (this.program === program) this.receive(message as Message | null);
      },
      exit: reason => {
        if (this.program === program) this.lose(reason);
      },
    });

    return program;
  }

  /** Sees that the process keeps answering, until it has done so with no script left in it. */
  private watch(): void {
    if (this.beat) return;
    this.missed = 0;
    this.beat = setInterval(() => {
      if (this.missed === MISSED_BEATS) {
        this.lose(
          `a script ran for ${(BEAT_MS * MISSED_BEATS) / 1000} seconds without awaiting anything`,
        );

        return;
      }

      this.missed++;
      this.program?.send({ping: true});
    }, BEAT_MS);

    this.beat.unref();
  }

  private receive(message: Message | null): void {
    if (message?.pong) {
      this.missed = 0;
      if (this.runs.size) return;
      // With nothing to keep, starting another costs less than its memory.
      if (message.empty) this.end();
      else this.unwatch();

      return;
    }

    // A script that was stopped gets no more answers.
    const run = this.runs.get(message?.run as number);
    if (!message || !run) return;

    if (message.done) {
      this.remove(message.run as number);
      if (message.error) run.reject(scriptError(message.error));
      else run.resolve(message.value);
    } else this.call(run, message);
  }

  private call(run: Run, {run: id, call, name, args}: Message): void {
    const answer = (reply: {value: unknown} | {error: string}) => {
      if (this.runs.get(id as number) === run)
        this.program?.send({run: id, reply: call, ...reply});
    };

    const result = new Promise(resolve => {
      const helper = run.helpers.get(name as string);
      if (!helper) throw new Error('Unknown helper.');
      // JSON has no undefined, which is what a script means by leaving an argument out.
      const given = Array.isArray(args) ? args.map(a => a ?? undefined) : [];
      resolve(helper(...given));
    })
      .then(value => answer({value}))
      .catch(err =>
        answer({error: err instanceof Error ? err.message : String(err)}),
      )
      .finally(() => run.calls.delete(result));

    run.calls.add(result);
  }

  private remove(id: number): void {
    this.runs.get(id)?.release();
    this.runs.delete(id);
    if (!this.runs.size) this.program?.unref();
  }

  /** Ends the process, failing the scripts in it. */
  private lose(reason: string): void {
    const runs = [...this.runs.values()];
    this.runs.clear();
    this.end();
    this.lost = reason;

    for (const run of runs) {
      run.release();
      run.reject(new Error(`The script process ended: ${reason}.`));
    }
  }

  private end(): void {
    this.unwatch();
    this.program?.kill();
    this.program = undefined;
  }

  private unwatch(): void {
    clearInterval(this.beat);
    this.beat = undefined;
  }
}

function helpersOf(api: Script['api']): Map<string, Helper> {
  return new Map(
    Object.entries(api).flatMap(([name, value]): [string, Helper][] =>
      typeof value === 'function'
        ? [[name, value as Helper]]
        : Object.entries(value).map(([member, helper]) => [
            `${name}.${member}`,
            helper as Helper,
          ]),
    ),
  );
}

function scriptError({message, stack}: NonNullable<Message['error']>): Error {
  const err = new Error(typeof message === 'string' ? message : undefined);
  err.stack = typeof stack === 'string' ? stack : undefined;

  return err;
}
