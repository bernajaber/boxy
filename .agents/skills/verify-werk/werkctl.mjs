#!/usr/bin/env node
// werkctl: drive this checkout's dev build of Boxy on its own data folder, through its UI, and keep proof.
// Every command prints one JSON object ({ok, ...}) and exits 0 or 1. `werkctl help` lists the commands.
import {appendFileSync, readFileSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';

import {
  numberFlag,
  parseArgs,
  parsePoint,
  pointIn,
  shotLabel,
} from './lib/args.mjs';
import {
  boxOf,
  describe,
  findNodes,
  formatTree,
  getTree,
  LookupError,
  resolve,
  suggestions,
} from './lib/ax.mjs';
import {logStep, nextFile, taskName, writeIndex} from './lib/evidence.mjs';
import {click, drag, hover, insertText, press} from './lib/input.mjs';
import {
  cleanup,
  doctor,
  forceQuit,
  quit,
  launch,
  logs,
  WerkctlError,
  page,
  reload,
  status,
} from './lib/instance.mjs';
import {
  call,
  measureCall,
  seedFake,
  seedProfile,
  seedProject,
  seedScale,
  seedSettings,
} from './lib/seed.mjs';
import {paths, readState, SKILL_DIR} from './lib/state.mjs';

const sleep = ms => new Promise(r => setTimeout(r, ms));

const HELP = {
  launch:
    '[--fresh] [--show] [--model script.json]  start the fake model and the dev build (window hidden unless --show), seed the fake profile, run doctor; --model loads turns before the app starts, for a run it goes on with by itself',
  'force-quit':
    'kill the app mid-work as a crash would, keeping its data; launch starts it again',
  quit: 'quit the app as the user does, keeping its data; launch starts it again',
  doctor: 'check the instance is ours, healthy and on its own data folder',
  status: 'whether the instance is running',
  logs: '[--tail n] [--grep re] [--file app|fake]  app or fake-model output',
  cleanup:
    '[--keep-data]  stop the instance and remove its data (evidence stays)',
  snapshot:
    '[--interactive] [--root role:name]  accessibility tree as role "name" [ref] lines',
  screenshot: '[label]  PNG of the window',
  a11y: '[label] [--check]  scan the window with axe. Use --check to fail on violations',
  find: '<role> [name|/re/]  matches with refs and boxes',
  eval: '<js>  run in the renderer (setup/read only, never proof of an action)',
  call: '<method> [json-args-array]  window.n8nWerk[method](...args) (setup/read only)',
  click:
    '<role> <name> [--nth n] [--double] [--right] [--then-press-first keys] [--then-type text] [--then-press keys]  or click <ref>, or click --at x,y for what no snapshot lists (inside a frame), in CSS pixels',
  hover: '<role> <name> [--nth n]  or hover <ref>',
  drag: '<role> <name> --to <ref|x,y> [--edge left|right|top|bottom] [--shot label] [--cancel]  drag an element onto another (its middle, or just inside an edge) or to a point, in CSS pixels: a drag and drop where it is draggable, else the pointer held down (a resize handle); --shot takes a screenshot while it is held there; --cancel lets go without dropping',
  type: '<role> <name> <text> [--nth n]  click the element, then insert the text',
  press: '<keys>  e.g. Enter, Escape, Meta+K, "Shift+Tab Enter"',
  insert:
    '<text>  insert text into whatever has focus (for fields with no name)',
  send: '<prompt>  type into the composer and press Enter',
  'wait-for': '<role> [name] [--gone] [--timeout ms]',
  'wait-settle':
    '[--timeout ms]  no thread running, no model request in flight, DOM quiet',
  reload: 'reload the window and wait for it',
  model: '<script.json|-> [--append]  load fake-model turns',
  requests: '[--last n]  what the app sent the fake model',
  profile:
    '<name>  seed a models.json profile (fake, anthropic, …) and select it',
  seed: 'project <name> [--files dir] | settings <json> | scale [--projects n --files n --threads n --mcp n]',
  measure:
    '<method> [json-args] [--runs n]  time a window.n8nWerk call in the app: p50, p95, max in ms',
  evidence: '[--verdict v] [--note text]  write index.md for --task',
};

const ok = body => ({ok: true, ...body});

function need(value, what) {
  if (value === undefined || value === true || value === '')
    throw new WerkctlError(`missing ${what}`);

  return value;
}

/** An element by ref (e123) or by role and name. */
async function target(cdp, positionals, flags) {
  const [a, b] = positionals;
  need(a, '<role> or <ref>');

  if (/^e\d+$/.test(a)) {
    const backendDOMNodeId = Number(a.slice(1));
    const nodes = await getTree(cdp);
    const node = nodes.find(
      n => n.backendDOMNodeId === backendDOMNodeId && !n.ignored,
    );

    if (!node)
      throw new WerkctlError(
        `no element ${a} on the page now: take a new snapshot`,
      );

    return {node, rest: positionals.slice(1)};
  }

  const node = await resolve(cdp, a, b, {
    nth: flags.nth === undefined ? undefined : numberFlag(flags, 'nth'),
  });

  return {node, rest: positionals.slice(2)};
}

async function withPage(fn) {
  const cdp = await page();

  try {
    return await fn(cdp);
  } finally {
    cdp.close();
  }
}

async function fake(path, init) {
  const state = readState();
  if (!state?.fake?.port)
    throw new WerkctlError('not launched: run werkctl launch');
  const res = await fetch(`http://127.0.0.1:${state.fake.port}${path}`, {
    ...init,
    signal: AbortSignal.timeout(5000),
  }).catch(() => {
    throw new WerkctlError(
      `the fake model doesn't answer on port ${state.fake.port}: run werkctl doctor`,
    );
  });

  const body = await res.json();
  if (!res.ok)
    throw new WerkctlError(body.error ?? `fake model said ${res.status}`, body);

  return body;
}

async function screenshot(cdp, task, label) {
  const {data} = await cdp.send('Page.captureScreenshot', {format: 'png'});
  const file = task
    ? nextFile(task, label, 'png')
    : // Nothing of the label names a folder: it stays in the logs.
      join(
        paths.logs,
        `${Date.now()}-${String(label ?? 'shot').replace(/[^\w.-]+/g, '-')}.png`,
      );

  writeFileSync(file, Buffer.from(data, 'base64'));

  return file;
}

/** The composer: its role is textbox; its label changes with the thread, so it's found by its data attribute. */
async function composer(cdp) {
  const {root} = await cdp.send('DOM.getDocument', {depth: 0});
  const {nodeId} = await cdp.send('DOM.querySelector', {
    nodeId: root.nodeId,
    selector: '[data-composer-input]',
  });

  if (!nodeId)
    throw new WerkctlError(
      'no composer on screen: open a thread or the new-thread screen',
    );
  const {node} = await cdp.send('DOM.describeNode', {nodeId});

  return node.backendNodeId;
}

async function threadsBusy(cdp) {
  const ws = await call(cdp, 'getAppState');

  return ws.threads
    .filter(t => t.status === 'running')
    .map(t => ({id: t.id, title: t.title}));
}

const QUIET_MS = 500;
const QUIET_PROBE = `(() => {
  if (!window.__werkctlQuiet) {
    window.__werkctlQuiet = {at: Date.now()};
    new MutationObserver(() => { window.__werkctlQuiet.at = Date.now(); })
      .observe(document.body, {subtree: true, childList: true, characterData: true, attributes: true});
  }
  return Date.now() - window.__werkctlQuiet.at;
})()`;

async function captureSubmission(cdp, stage) {
  const dir = process.env.BOXY_DIAG_DIR;
  if (!dir) return;
  try {
    const value = await cdp.evaluate(`(() => {
      const c = window.__boxyCapture;
      return {enabled: Boolean(c), composerHook: Boolean(window.__boxyComposerHook), senderHook: Boolean(window.__boxySenderHook), submitCalled: Boolean(c?.submitCalled), submitAccepted: Boolean(c?.submitAccepted), hostCall: Boolean(c?.hostCall), ackReceived: Boolean(c?.ackReceived), ackValue: Boolean(c?.ackValue), ackError: Boolean(c?.ackError)};
    })()`);
    appendFileSync(
      join(dir, 'capture.jsonl'),
      JSON.stringify({stage, ...value}) + '\n',
    );
  } catch {
    appendFileSync(
      join(dir, 'capture.jsonl'),
      JSON.stringify({stage, observationFailed: true}) + '\n',
    );
  }
}

const commands = {
  async launch({flags}) {
    const result = await launch({
      fresh: Boolean(flags.fresh),
      show: Boolean(flags.show),
      script: typeof flags.model === 'string' ? flags.model : undefined,
    });

    if (result.already) return ok({already: true, doctor: result.doctor});

    const seeded = await withPage(cdp => seedFake(cdp, result.state.fake.port));
    (await reload(result.state)).close();
    const report = await doctor();
    if (!report.ok)
      throw new WerkctlError('blocked: launched, but doctor fails', {
        checks: report.checks,
      });

    return ok({
      stateDir: result.state.stateDir,
      debugPort: result.state.app.debugPort,
      fakePort: result.state.fake.port,
      repos: paths.repos,
      seeded,
      doctor: report.checks.map(
        c => `${c.pass ? 'pass' : 'FAIL'} ${c.name}: ${c.detail}`,
      ),
    });
  },

  async doctor() {
    const report = await doctor();
    if (!report.ok)
      throw new WerkctlError(
        `blocked: ${report.checks
          .filter(c => !c.pass && c.required)
          .map(c => c.name)
          .join(', ')}`,
        {checks: report.checks},
      );

    return ok({checks: report.checks.map(c => `pass ${c.name}: ${c.detail}`)});
  },

  status: () => status(),

  'force-quit': () => forceQuit(),

  quit: () => quit(),

  logs: ({flags}) =>
    logs({
      tail: numberFlag(flags, 'tail', 60),
      grep: typeof flags.grep === 'string' ? flags.grep : undefined,
      file: flags.file === 'fake' ? 'fake' : 'app',
    }),

  cleanup: ({flags}) => cleanup({keepData: Boolean(flags['keep-data'])}),

  snapshot: ({flags, task}) =>
    withPage(async cdp => {
      const nodes = await getTree(cdp);
      let rootNode;

      if (typeof flags.root === 'string') {
        const i = flags.root.indexOf(':');
        const [r, n] =
          i < 0
            ? [flags.root, undefined]
            : [flags.root.slice(0, i), flags.root.slice(i + 1)];

        const found = findNodes(nodes, r, n);
        if (found.length !== 1)
          throw new WerkctlError(
            `--root ${flags.root}: ${found.length} matches`,
            {
              matches: found.slice(0, 10).map(describe),
            },
          );
        rootNode = found[0];
      }

      const lines = formatTree(nodes, {
        interactive: Boolean(flags.interactive),
        rootNode,
      });

      let file;

      if (task) {
        file = nextFile(task, 'snapshot', 'txt');
        writeFileSync(file, lines.join('\n') + '\n');
      }

      return ok({lines, ...(file ? {file} : {})});
    }),

  a11y: ({positionals, flags, task}) =>
    withPage(async cdp => {
      const {scanAccessibility} =
        await import('../../../scripts/accessibility.mjs');

      const report = await scanAccessibility(cdp);
      const file = task && nextFile(task, positionals[0] ?? 'a11y', 'json');
      if (file) writeFileSync(file, JSON.stringify(report, null, 2) + '\n');
      const summary = {
        version: report.version,
        passed: report.passed.length,
        violations: report.violations.map(rule => ({
          id: rule.id,
          nodes: rule.nodes.length,
        })),
        incomplete: report.incomplete.map(rule => rule.id),
        animations: report.animations.length,
        ...(file ? {file} : {}),
      };

      if (flags.check && report.violations.length)
        throw new WerkctlError('Accessibility violations found', summary);

      return ok(summary);
    }),

  screenshot: ({positionals, task}) =>
    withPage(async cdp =>
      ok({file: await screenshot(cdp, task, positionals[0])}),
    ),

  find: ({positionals}) =>
    withPage(async cdp => {
      const [r, n] = positionals;
      const nodes = await getTree(cdp);
      const found = findNodes(nodes, need(r, '<role>'), n);
      const matches = [];

      for (const node of found.slice(0, 20)) {
        const box = await boxOf(cdp, node.backendDOMNodeId).catch(() => null);
        matches.push({...describe(node), box});
      }

      return ok({count: found.length, matches});
    }),

  eval: ({positionals}) =>
    withPage(async cdp =>
      ok({value: await cdp.evaluate(need(positionals.join(' '), '<js>'))}),
    ),

  call: ({positionals}) =>
    withPage(async cdp => {
      const [method, json] = positionals;
      let args = [];

      if (json !== undefined) {
        try {
          args = JSON.parse(json);
        } catch {
          throw new WerkctlError(
            'call args must be a JSON array, e.g. \'["id"]\'',
          );
        }

        if (!Array.isArray(args)) args = [args];
      }

      return ok({value: await call(cdp, need(method, '<method>'), args)});
    }),

  click: ({positionals, flags}) =>
    withPage(async cdp => {
      // A point, for what the accessibility tree doesn't hold: a frame's page is another document.
      const at = flags.at === undefined ? null : parsePoint(flags.at);

      if (flags.at !== undefined && !at)
        throw new WerkctlError('--at takes a point (x,y)');

      const node = at ? null : (await target(cdp, positionals, flags)).node;
      const box = at
        ? {cx: at.x, cy: at.y}
        : await boxOf(cdp, node.backendDOMNodeId);

      await click(cdp, box.cx, box.cy, {
        button: flags.right ? 'right' : 'left',
        clickCount: flags.double ? 2 : 1,
      });

      // Fields that only live while focused (inline rename) lose focus when this
      // connection closes, so follow-up input has to happen here.
      if (typeof flags['then-press-first'] === 'string')
        await press(cdp, flags['then-press-first']);
      if (typeof flags['then-type'] === 'string')
        await insertText(cdp, flags['then-type']);
      if (typeof flags['then-press'] === 'string')
        await press(cdp, flags['then-press']);

      return ok({
        ...(node && {clicked: describe(node)}),
        at: {x: Math.round(box.cx), y: Math.round(box.cy)},
      });
    }),

  drag: ({positionals, flags, task}) =>
    withPage(async cdp => {
      const {node} = await target(cdp, positionals, flags);
      const where = String(need(flags.to, '--to <ref|x,y>'));
      const ref = /^e\d+$/.test(where) ? Number(where.slice(1)) : null;
      let to;
      let label;

      try {
        label = shotLabel(flags);
      } catch (err) {
        throw new WerkctlError(err.message);
      }

      const targetBox = scroll =>
        boxOf(cdp, ref, {scroll}).catch(() => {
          throw new WerkctlError(
            `no element ${where} on the page now: take a new snapshot`,
          );
        });

      // Measuring an element scrolls it into view, which can move the other one (two tabs of a strip that scrolls).
      // The target comes into view first, then what's dragged, where the press has to land; the target is then read
      // where that left it.
      if (ref !== null) await targetBox(true);
      const from = await boxOf(cdp, node.backendDOMNodeId);

      if (ref === null) {
        to = parsePoint(where);

        if (!to)
          throw new WerkctlError('--to takes a ref (e123) or a point (x,y)');
      } else {
        const box = await targetBox(false);

        try {
          to = pointIn(box, flags.edge);
        } catch (err) {
          throw new WerkctlError(err.message);
        }
      }

      let held;

      const how = await drag(
        cdp,
        {x: from.cx, y: from.cy},
        to,
        label
          ? async () => (held = await screenshot(cdp, task, label))
          : undefined,
        {cancel: Boolean(flags.cancel)},
      );

      return ok({
        dragged: describe(node),
        how,
        ...(flags.cancel && {cancelled: true}),
        to: {x: Math.round(to.x), y: Math.round(to.y)},
        ...(held && {file: held}),
      });
    }),

  hover: ({positionals, flags}) =>
    withPage(async cdp => {
      const {node} = await target(cdp, positionals, flags);
      const box = await boxOf(cdp, node.backendDOMNodeId);
      await hover(cdp, box.cx, box.cy);

      return ok({hovered: describe(node)});
    }),

  type: ({positionals, flags}) =>
    withPage(async cdp => {
      const {node, rest} = await target(cdp, positionals, flags);
      const text = need(rest.join(' '), '<text>');
      const box = await boxOf(cdp, node.backendDOMNodeId);
      await click(cdp, box.cx, box.cy);
      await insertText(cdp, text);

      return ok({typed: text.length, into: describe(node)});
    }),

  insert: ({positionals}) =>
    withPage(async cdp => {
      const text = need(positionals.join(' '), '<text>');
      await insertText(cdp, text);

      return ok({inserted: text.length});
    }),

  press: ({positionals}) =>
    withPage(async cdp => {
      const keys = need(positionals.join(' '), '<keys>');
      await press(cdp, keys);

      return ok({pressed: keys});
    }),

  send: ({positionals}) =>
    withPage(async cdp => {
      const prompt = need(positionals.join(' '), '<prompt>');
      const before = new Set(
        (await call(cdp, 'getAppState')).threads.map(t => t.id),
      );

      const diagnosticDir = process.env.BOXY_DIAG_DIR;
      const observe = async stage => {
        if (!diagnosticDir) return;
        try {
          const metadata = await cdp.evaluate(`(() => {
            const input = document.querySelector('[data-composer-input]');
            return {present: Boolean(input), focused: input === document.activeElement,
              containsFocus: Boolean(input?.contains(document.activeElement)),
              hasContent: Boolean(input?.textContent?.trim() || input?.value),
              events: window.__boxyDiagnosticEvents || []};
          })()`);
          appendFileSync(
            join(diagnosticDir, 'renderer.jsonl'),
            JSON.stringify({stage, ...metadata}) + '\n',
          );
        } catch {
          appendFileSync(
            join(diagnosticDir, 'renderer.jsonl'),
            JSON.stringify({stage, observationFailed: true}) + '\n',
          );
        }
      };
      if (diagnosticDir)
        await cdp.evaluate(`(() => {
        window.__boxyCapture = {submitCalled:false, submitAccepted:false, hostCall:false, ackReceived:false, ackValue:false, ackError:false};
        window.__boxyDiagnosticEvents = [];
        for (const type of ['focusin', 'focusout', 'keydown', 'keyup', 'input', 'submit']) {
          document.addEventListener(type, event => {
            const input = document.querySelector('[data-composer-input]');
            window.__boxyDiagnosticEvents.push({type, onComposer: Boolean(input && (event.target === input || input.contains(event.target))),
              enter: (type === 'keydown' || type === 'keyup') && event.key === 'Enter',
              defaultPrevented: event.defaultPrevented});
          }, true);
          if (type === 'keydown' || type === 'submit') document.addEventListener(type, event => {
            const input = document.querySelector('[data-composer-input]');
            window.__boxyDiagnosticEvents.push({type, phase: 'bubble', onComposer: Boolean(input && (event.target === input || input.contains(event.target))),
              enter: type === 'keydown' && event.key === 'Enter', defaultPrevented: event.defaultPrevented});
          });
        }
      })()`);
      await captureSubmission(cdp, 'preflight');
      await observe('before-click');
      const box = await boxOf(cdp, await composer(cdp));
      await click(cdp, box.cx, box.cy);
      await observe('after-click');
      await insertText(cdp, prompt);
      await observe('after-input');
      await press(cdp, 'Enter');
      await observe('after-enter');
      await captureSubmission(cdp, 'after-enter');

      // A new thread shows up once the host creates it; an open thread keeps its id.
      let thread = null;

      for (let i = 0; i < 20 && !thread; i++) {
        const ws = await call(cdp, 'getAppState');
        const fresh = ws.threads.find(t => !before.has(t.id));
        if (diagnosticDir)
          appendFileSync(
            join(diagnosticDir, 'state.jsonl'),
            JSON.stringify({
              poll: i,
              threadCount: ws.threads.length,
              fresh: Boolean(fresh),
              active: Boolean(ws.activeThreadId),
              activeWasExisting: Boolean(
                ws.activeThreadId && before.has(ws.activeThreadId),
              ),
            }) + '\n',
          );
        if (fresh || (ws.activeThreadId && before.has(ws.activeThreadId)))
          thread = fresh?.id ?? ws.activeThreadId;
        else await sleep(250);
      }

      await captureSubmission(cdp, 'after-poll');
      return ok({sent: prompt, thread});
    }),

  'wait-for': ({positionals, flags}) =>
    withPage(async cdp => {
      const [r, n] = positionals;
      need(r, '<role>');
      const timeout = numberFlag(flags, 'timeout', 15_000);
      const gone = Boolean(flags.gone);
      const end = Date.now() + timeout;

      while (Date.now() < end) {
        const found = findNodes(await getTree(cdp), r, n);
        if (gone ? found.length === 0 : found.length > 0)
          return ok({
            found: gone ? 0 : found.length,
            ...(gone ? {} : {first: describe(found[0])}),
          });
        await sleep(200);
      }

      const nodes = await getTree(cdp);
      throw new WerkctlError(
        `${r}${n ? ` "${n}"` : ''} ${gone ? 'still there' : 'never showed up'} after ${timeout} ms`,
        gone ? {} : {near: suggestions(nodes, r, n)},
      );
    }),

  'wait-settle': ({flags}) =>
    withPage(async cdp => {
      const timeout = numberFlag(flags, 'timeout', 60_000);
      const end = Date.now() + timeout;
      let busy;

      await sleep(300); // let a just-sent message reach the host

      while (Date.now() < end) {
        const [running, model, quietFor] = await Promise.all([
          threadsBusy(cdp),
          fake('/__fake/state'),
          cdp.evaluate(QUIET_PROBE),
        ]);

        busy = {running, inFlight: model.inFlight, quietFor};

        if (!running.length && !model.inFlight && quietFor >= QUIET_MS) {
          await captureSubmission(cdp, 'settled');
          const flagged = (await fake('/__fake/requests')).requests.filter(
            r => r.flags.length,
          );

          return ok({
            settled: true,
            remainingTurns: model.remaining,
            ...(flagged.length
              ? {flagged: flagged.map(r => ({n: r.n, flags: r.flags}))}
              : {}),
          });
        }

        await sleep(250);
      }

      throw new WerkctlError(`not settled after ${timeout} ms`, {busy});
    }),

  async reload() {
    (await reload()).close();

    return ok({reloaded: true});
  },

  async model({positionals, flags}) {
    const src = need(positionals[0], '<script.json> or -');
    let raw;

    if (src === '-') raw = readFileSync(0, 'utf8');
    else {
      const candidates = [
        src,
        join(SKILL_DIR, src),
        join(SKILL_DIR, 'scripts', src),
      ];

      const file = candidates.find(f => {
        try {
          return readFileSync(f) && true;
        } catch {
          return false;
        }
      });

      if (!file)
        throw new WerkctlError(`no script ${src}`, {tried: candidates});
      raw = readFileSync(file, 'utf8');
    }

    let script;

    try {
      script = JSON.parse(raw);
    } catch (err) {
      throw new WerkctlError(`script isn't JSON: ${err.message}`);
    }

    const body = await fake('/__fake/script', {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify({script, append: Boolean(flags.append)}),
    });

    return ok({total: body.total, remaining: body.remaining});
  },

  async requests({flags}) {
    const last = numberFlag(flags, 'last', 10);
    const body = await fake(`/__fake/requests?last=${last}`);

    return ok({requests: body.requests});
  },

  profile: ({positionals}) =>
    withPage(async cdp => {
      const state = readState();

      return ok(
        await seedProfile(cdp, need(positionals[0], '<name>'), state.fake.port),
      );
    }),

  seed: ({positionals, flags}) =>
    withPage(async cdp => {
      const [what, arg] = positionals;

      if (what === 'project')
        return ok(
          await seedProject(cdp, need(arg, '<name>'), {
            files: typeof flags.files === 'string' ? flags.files : undefined,
          }),
        );
      if (what === 'settings')
        return ok({settings: await seedSettings(cdp, need(arg, '<json>'))});

      if (what === 'scale') {
        const sizes = {};

        for (const key of ['projects', 'files', 'threads', 'mcp'])
          if (flags[key] !== undefined) sizes[key] = numberFlag(flags, key);

        return ok(await seedScale(cdp, sizes));
      }

      throw new WerkctlError(
        'seed takes project <name>, settings <json> or scale',
      );
    }),

  measure: ({positionals, flags}) =>
    withPage(async cdp => {
      const [method, args] = positionals;

      return ok(
        await measureCall(
          cdp,
          need(method, '<method>'),
          args ? JSON.parse(args) : [],
          flags.runs ? numberFlag(flags, 'runs') : 20,
        ),
      );
    }),

  evidence({flags, task}) {
    if (!task) throw new WerkctlError('evidence needs --task <name>');
    const index = writeIndex(task, {
      verdict: typeof flags.verdict === 'string' ? flags.verdict : undefined,
      note: typeof flags.note === 'string' ? flags.note : undefined,
    });

    return ok(index);
  },

  help: () =>
    ok({
      usage: 'werkctl <command> [args] [--task <name>]',
      commands: Object.entries(HELP).map(([c, h]) => `${c} ${h}`),
    }),
};

async function main() {
  const {command, positionals, flags} = parseArgs(process.argv.slice(2));
  const name = command ?? 'help';
  const run = commands[name];
  let task = null;
  let result;

  try {
    task = taskName(flags);
    if (!run)
      throw new WerkctlError(`unknown command "${name}": run werkctl help`);
    if (flags.help && name !== 'help')
      result = ok({usage: `werkctl ${name} ${HELP[name] ?? ''}`});
    else result = await run({positionals, flags, task});
  } catch (err) {
    result = {
      ok: false,
      error: err.message,
      ...(err instanceof LookupError ? {near: err.near} : {}),
      ...(err instanceof WerkctlError ? err.extra : {}),
    };

    // A failed lookup or wait gets a screenshot, so the evidence shows what was on screen instead.
    if (task && ['click', 'type', 'hover', 'wait-for', 'send'].includes(name))
      result.screenshot = await page()
        .then(async cdp => {
          try {
            return await screenshot(cdp, task, `failed-${name}`);
          } finally {
            cdp.close();
          }
        })
        .catch(() => undefined);
  }

  if (task && name !== 'evidence' && name !== 'help') {
    const args =
      name === 'call' || name === 'eval'
        ? positionals.map(a => a.slice(0, 200))
        : positionals;

    logStep(task, name, args, result);
  }

  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  process.exitCode = result.ok ? 0 : 1;
}

await main();
