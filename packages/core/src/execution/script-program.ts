/**
 * The program `ScriptProcess` runs scripts in, as source text for `Sandbox.isolate`. Each script gets a VM context, for
 * clean globals rather than for safety: a script that gets out of it is still in this process, which can reach nothing.
 * `state` belongs to the process, so every script of a session shares it.
 */
export const SCRIPT_PROGRAM = String.raw`
const {writeFileSync} = require('node:fs');
const {stripTypeScriptTypes} = require('node:module');
const {isRegExp} = require('node:util/types');
const {createContext, Script} = require('node:vm');

/** How long a script may run before its first await. */
const START_TIMEOUT_MS = 5_000;

const state = Object.create(null);
const runs = new Map();
let lastCall = 0;

// Written at once, so what a script logged is out before it gets stuck.
const send = message =>
  writeFileSync(
    1,
    JSON.stringify(message, (_key, value) =>
      isRegExp(value) ? {source: value.source, flags: value.flags} : value,
    ) + '\n',
  );

/** What a script threw, which can be anything, even something that can't be made a string. */
function describe(err) {
  try {
    return {
      message: String(err instanceof Error ? err.message : err),
      stack: err?.stack && String(err.stack),
    };
  } catch {
    return {message: 'The script threw something that is not an error.'};
  }
}

/** Compiles a script as JavaScript, or without its type annotations when it turns out to be TypeScript. */
function compile(code, filename) {
  const wrapped = '(async () => {\n' + code + '\n})()';

  try {
    return new Script(wrapped, {filename});
  } catch (err) {
    try {
      return new Script(stripTypeScriptTypes(wrapped), {filename});
    } catch {
      throw err;
    }
  }
}

function start({run, code, filename, helpers, namespaces}) {
  const waiting = new Map();
  const timers = new Set();
  runs.set(run, {waiting, timers});

  const helper = name => (...args) => {
    const result = new Promise((resolve, reject) => {
      const call = ++lastCall;
      // A function crosses as its source: it is meant for a page, not for the host.
      const sent = args.map(a =>
        typeof a === 'function' ? {function: String(a)} : a,
      );
      send({run, call, name, args: sent});
      waiting.set(call, {resolve, reject});
    });
    // A script may not await its calls.
    result.catch(() => {});

    return result;
  };

  const globals = Object.assign(Object.create(null), {
    state,
    atob,
    btoa,
    TextEncoder,
    TextDecoder,
    URL,
    URLSearchParams,
    structuredClone,
    setTimeout: (fn, ms, ...args) => {
      const timer = setTimeout(() => {
        timers.delete(timer);
        fn(...args);
      }, ms);
      timers.add(timer);

      return timer;
    },
    clearTimeout: timer => {
      timers.delete(timer);
      clearTimeout(timer);
    },
  });

  for (const name of helpers) {
    const [group, member] = name.split('.');
    if (member) (globals[group] ??= Object.create(null))[member] = helper(name);
    else globals[name] = helper(name);
  }

  if (globals.log) {
    const write = globals.log;
    const log = (...args) => {
      write(
        args
          .map(a => (typeof a === 'string' ? a : JSON.stringify(a)))
          .join(' '),
      );
    };
    globals.log = log;
    globals.console = {log, warn: log, error: log};
  }

  const callTool = globals.call;

  for (const name of namespaces) {
    if (!/^[a-zA-Z_$][\w$]*$/.test(name) || name in globals) continue;
    globals[name] = new Proxy(Object.create(null), {
      get: (_target, tool) =>
        typeof tool === 'string'
          ? args => callTool(name, tool, args ?? {})
          : undefined,
    });
  }

  const finish = outcome => {
    stop(run);
    send({run, done: true, ...outcome});
  };

  new Promise(resolve => {
    const context = createContext(globals);
    resolve(
      compile(code, filename).runInContext(context, {
        timeout: START_TIMEOUT_MS,
      }),
    );
  })
    .then(value => finish({value}))
    .catch(err => finish({error: describe(err)}));
}

/** Leaves a script where it is: nothing it waits for comes any more. */
function stop(run) {
  for (const timer of runs.get(run)?.timers ?? []) clearTimeout(timer);
  runs.delete(run);
}

function receive(message) {
  if (message.ping) send({pong: true, empty: !Object.keys(state).length});
  else if (message.stop) stop(message.stop);
  else if (message.reply) {
    const waiting = runs.get(message.run)?.waiting;
    const call = waiting?.get(message.reply);
    waiting?.delete(message.reply);
    if ('error' in message) call?.reject(new Error(message.error));
    else call?.resolve(message.value);
  } else start(message);
}

// What a script leaves unhandled must not end the process, and other scripts and the state with it.
process.on('uncaughtException', () => {});

let line = [];

process.stdin
  .setEncoding('utf8')
  .on('data', text => {
    for (const [i, piece] of text.split('\n').entries()) {
      if (i > 0) {
        const message = JSON.parse(line.join(''));
        line = [];
        receive(message);
      }
      line.push(piece);
    }
  })
  .on('end', () => process.exit());
`;
