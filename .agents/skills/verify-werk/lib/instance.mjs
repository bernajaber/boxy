// The test instance: this checkout's dev build on its own data folder, plus the fake model server.
import {execFileSync, spawn} from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';

import {appTarget, Cdp, targets} from './cdp.mjs';
import {
  alive,
  CHECKOUT,
  freePort,
  paths,
  readState,
  real,
  SKILL_DIR,
  STATE_DIR,
  writeState,
} from './state.mjs';

const sleep = ms => new Promise(r => setTimeout(r, ms));

/** Chromium flags for the test instance: the agent's seatbelt kills Electron's own sandbox and GPU process. */
const ELECTRON_ARGS = (
  process.env.LOOPCTL_ELECTRON_ARGS ?? '--no-sandbox --disable-gpu'
)
  .split(' ')
  .filter(Boolean);

const LAUNCH_TIMEOUT = Number(process.env.LOOPCTL_LAUNCH_TIMEOUT ?? 120_000);

/** The user's real data folder: doctor checks our fake endpoint never shows up there. */
/** Variables that carry a connected service's credentials (GitHub, Slack, Linear, Sentry, Notion, PostHog, Hex, n8n…). */
export const SERVICE_ENV =
  /^(GH|GITHUB|GITLAB|SLACK|LINEAR|SENTRY|NOTION|POSTHOG|HEX|N8N|LANGSMITH|LANG_TRACER|MORPH|JIRA|ATLASSIAN|STRIPE|AWS|GOOGLE_APPLICATION)_|(_TOKEN|_SECRET|_PASSWORD)$/i;
export const MODEL_ENV =
  /^(ANTHROPIC|OPENAI|GOOGLE_GENERATIVE_AI|GEMINI|OPENROUTER|MISTRAL|GROQ|XAI|DEEPSEEK|AZURE_OPENAI)_/i;

/** Why an MCP server in the app under test could reach something live, or null when it is local. */
export function liveServer(name, config) {
  if (config?.disabled) return null;

  if (config?.url) {
    let host = '';

    try {
      host = new URL(config.url).hostname;
    } catch {}

    return ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host)
      ? null
      : `${name} points at ${config.url}`;
  }

  // The scale seeder's idle placeholder, or a script inside the throwaway folders.
  const local =
    config?.command === 'node' &&
    (config.args?.[0] === '-e' ||
      (config.args?.[0] ?? '').startsWith(STATE_DIR));

  return local ? null : `${name} runs ${config?.command ?? '?'}`;
}

const REAL_DATA = existsSync(
  join(homedir(), 'Library', 'Application Support', 'Boxy'),
)
  ? join(homedir(), 'Library', 'Application Support', 'Boxy')
  : join(homedir(), 'Library', 'Application Support', 'n8n Loop');

// oxlint-disable-next-line no-control-regex
const stripAnsi = s => s.replace(/\x1b\[[0-9;]*m/g, '');

export function logTail(lines = 40, file = paths.appLog) {
  try {
    return stripAnsi(readFileSync(file, 'utf8'))
      .split('\n')
      .filter(l => l.trim())
      .slice(-lines);
  } catch {
    return [];
  }
}

function rendererUrl() {
  try {
    const m = /Local:\s+(http:\/\/localhost:\d+\/)/.exec(
      stripAnsi(readFileSync(paths.appLog, 'utf8')),
    );

    return m?.[1];
  } catch {
    return undefined;
  }
}

function git(args) {
  try {
    return execFileSync('git', args, {
      cwd: CHECKOUT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return '';
  }
}

function checkoutInfo() {
  return {
    head: git(['rev-parse', '--short', 'HEAD']),
    dirty: git(['status', '--porcelain']).split('\n').filter(Boolean).length,
  };
}

export class WerkctlError extends Error {
  constructor(message, extra = {}) {
    super(message);
    this.extra = extra;
  }
}

function requireState() {
  const state = readState();
  if (!state?.app?.pid)
    throw new WerkctlError('not launched: run werkctl launch');

  return state;
}

/** Connects to the app's window. Focus is emulated: the test window is rarely the OS's focused one. */
export async function page(state = requireState()) {
  const list = await targets(state.app.debugPort);
  if (!list.length)
    throw new WerkctlError(
      `nothing answers on debugging port ${state.app.debugPort}: run werkctl doctor`,
    );
  const t = appTarget(list, state.app.rendererUrl);
  if (!t)
    throw new WerkctlError('the app window is not open', {
      targets: list.map(x => `${x.type} ${x.url}`),
    });
  const cdp = await Cdp.connect(t.webSocketDebuggerUrl);
  await cdp.send('Emulation.setFocusEmulationEnabled', {enabled: true});

  return cdp;
}

const READY = `(() => typeof window.n8nWerk === 'object' && (document.querySelector('#root')?.childElementCount ?? 0) > 0)()`;

/** Waits until the app window has rendered and its API is up; returns the connection. */
export async function waitReady(state, timeoutMs = LAUNCH_TIMEOUT, since = 0) {
  const end = Date.now() + timeoutMs;
  let last = 'no window yet';

  while (Date.now() < end) {
    if (state.app.pid && !alive(state.app.pid))
      throw new WerkctlError('the dev build exited', {log: logTail()});
    state.app.rendererUrl ??= rendererUrl();

    try {
      const cdp = await page(state);

      try {
        const origin = await cdp.evaluate('performance.timeOrigin');

        if (origin > since && (await cdp.evaluate(READY))) return cdp;
        last = origin > since ? 'window not rendered yet' : 'not reloaded yet';
      } catch (err) {
        last = err.message;
      }

      cdp.close();
    } catch (err) {
      last = err.message;
    }

    await sleep(500);
  }

  throw new WerkctlError(`the app wasn't ready in ${timeoutMs} ms: ${last}`, {
    log: logTail(),
  });
}

/** Reloads the window (location.reload is swallowed by the app; Page.reload isn't) and waits for it. */
export async function reload(state = requireState()) {
  const cdp = await page(state);
  const before = await cdp.evaluate('performance.timeOrigin');
  await cdp.send('Page.reload', {ignoreCache: false});
  cdp.close();

  return waitReady(state, 60_000, before);
}

function killGroup(pid, signal) {
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {}
  }
}

/** Stops only the processes recorded in state.json. */
export async function stopProcesses(state) {
  // Dead pids are skipped: the OS may have handed them to someone else's process since.
  const pids = [state?.app?.pid, state?.fake?.pid].filter(
    pid => pid && alive(pid),
  );

  for (const pid of pids) killGroup(pid, 'SIGTERM');
  for (let i = 0; i < 20 && pids.some(alive); i++) await sleep(250);
  for (const pid of pids.filter(alive)) killGroup(pid, 'SIGKILL');
  await sleep(200);

  return pids.filter(alive);
}

function wipe() {
  for (const dir of [paths.data, paths.home, paths.repos, paths.fakeDir])
    rmSync(dir, {recursive: true, force: true});
}

/** Starts the fake model and the dev build, waits for the window. Seeding is done by the caller. */
export async function launch({fresh = false, show = false} = {}) {
  const previous = readState();

  if (previous?.app?.pid && alive(previous.app.pid)) {
    const report = await doctor().catch(e => ({ok: false, error: e.message}));
    if (report.ok)
      return {ok: true, already: true, state: previous, doctor: report};
  }

  if (previous) await stopProcesses(previous);
  if (fresh) wipe();

  for (const dir of [
    paths.data,
    paths.home,
    paths.repos,
    paths.logs,
    paths.fakeDir,
  ])
    mkdirSync(dir, {recursive: true});
  writeFileSync(join(paths.data, 'telemetry-disabled'), '1\n', 'utf8');

  const debugPort = await freePort(9300);
  const fakePort = await freePort(9400, [debugPort]);

  const fake = spawn(
    process.execPath,
    [
      join(SKILL_DIR, 'fake-model', 'server.mjs'),
      '--port',
      String(fakePort),
      '--log',
      paths.requests,
    ],
    {
      detached: true,
      stdio: [
        'ignore',
        openSync(paths.fakeLog, 'a'),
        openSync(paths.fakeLog, 'a'),
      ],
    },
  );

  fake.unref();

  const desktop = join(CHECKOUT, 'apps', 'desktop');
  const env = {...process.env};
  // A werkctl started from inside a dev Loop must not inherit its renderer URL or data switches.
  for (const key of [
    'ELECTRON_RENDERER_URL',
    'ELECTRON_RUN_AS_NODE',
    'N8N_WERK_SEPARATE_DATA',
    'N8N_LOOP_SEPARATE_DATA',
    'ROKURA_SEPARATE_DATA',
  ])
    delete env[key];
  // Live tests never reach live services: drop the tokens a configured MCP server or tool would pick up from the
  // shell. Model keys stay, since real models are fine.
  for (const key of Object.keys(env))
    if (
      SERVICE_ENV.test(key) &&
      !MODEL_ENV.test(key) &&
      key !== 'N8N_WERK_FLAGS' &&
      key !== 'N8N_LOOP_FLAGS' &&
      key !== 'N8N_WERK_LOCAL_PG_URL' &&
      key !== 'N8N_LOOP_LOCAL_PG_URL'
    )
      delete env[key];
  env.PATH = [
    join(desktop, 'node_modules', '.bin'),
    join(CHECKOUT, 'node_modules', '.bin'),
    env.PATH,
  ].join(':');

  env.N8N_WERK_HOME = paths.home;
  env.ELECTRON_ENABLE_LOGGING = '1';
  env.TELEMETRY_DISABLED = '1';
  env.DO_NOT_TRACK = '1';
  env.WERK_TEST = '1';
  // The window stays hidden unless asked for, so a test run never pops up over the user's work.
  if (show) delete env.WERK_HIDE_WINDOW;
  else env.WERK_HIDE_WINDOW = '1';
  env.VITE_TELEMETRY_DISABLED = '1';

  const log = openSync(paths.appLog, 'w');
  const app = spawn(
    process.execPath,
    [
      join(desktop, 'scripts', 'dev.mjs'),
      '--remoteDebuggingPort',
      String(debugPort),
      '--',
      `--user-data-dir=${paths.data}`,
      ...ELECTRON_ARGS,
    ],
    {cwd: desktop, env, detached: true, stdio: ['ignore', log, log]},
  );

  app.unref();

  const state = {
    checkout: CHECKOUT,
    stateDir: STATE_DIR,
    launchedAt: new Date().toISOString(),
    launchedFrom: checkoutInfo(),
    app: {pid: app.pid, debugPort, rendererUrl: undefined},
    fake: {pid: fake.pid, port: fakePort},
    paths,
  };

  writeState(state);

  const cdp = await waitReady(state);
  cdp.close();
  writeState(state);

  const guard = await dataGuard(state);

  if (!guard.ok) {
    await stopProcesses(state);
    throw new WerkctlError(
      `blocked: the instance isn't on our data folder (${guard.detail}); stopped it`,
    );
  }

  return {ok: true, already: false, state};
}

async function dataGuard(state) {
  const cdp = await page(state);

  try {
    const dd = await cdp.evaluate('window.n8nWerk.devData()');
    const ok = real(dd.path) === real(paths.data);

    return {ok, detail: `uses ${dd.path}, expected ${paths.data}`};
  } finally {
    cdp.close();
  }
}

/** Every check named, pass or fail. `ok` only when all required ones pass. */
export async function doctor() {
  const state = readState();
  const checks = [];
  const add = (name, pass, detail, required = true) =>
    checks.push({name, pass, detail, required});

  add('state file', Boolean(state), state ? paths.state : 'run werkctl launch');

  if (!state) return {ok: false, checks};

  add('dev build process', alive(state.app.pid), `pid ${state.app.pid}`);
  add('fake model process', alive(state.fake.pid), `pid ${state.fake.pid}`);

  try {
    const r = await fetch(`http://127.0.0.1:${state.fake.port}/__fake/health`, {
      signal: AbortSignal.timeout(2000),
    });

    add('fake model answers', r.ok, `port ${state.fake.port}`);
  } catch {
    add('fake model answers', false, `nothing on port ${state.fake.port}`);
  }

  const list = await targets(state.app.debugPort);
  const t = appTarget(list, state.app.rendererUrl);
  add(
    'app window on debugging port',
    Boolean(t),
    t ? `${t.url} on ${state.app.debugPort}` : `port ${state.app.debugPort}`,
  );

  if (t) {
    try {
      const guard = await dataGuard(state);
      add('data folder is ours', guard.ok, guard.detail);
    } catch (err) {
      add('data folder is ours', false, err.message);
    }
  }

  let realTouched = false;

  try {
    const realSettings = readFileSync(join(REAL_DATA, 'settings.json'), 'utf8');
    realTouched =
      realSettings.includes(`127.0.0.1:${state.fake.port}`) ||
      realSettings.includes('"fake-main"');
  } catch {}

  add(
    'your data untouched',
    !realTouched,
    realTouched
      ? `${REAL_DATA}/settings.json mentions the fake model`
      : `no fake model in ${REAL_DATA}/settings.json`,
  );

  const live = [];

  try {
    const file = join(paths.home, 'mcp.json');
    const servers = existsSync(file)
      ? (JSON.parse(readFileSync(file, 'utf8')).mcpServers ?? {})
      : {};

    for (const [name, config] of Object.entries(servers)) {
      const why = liveServer(name, config);

      if (why) live.push(why);
    }
  } catch (err) {
    live.push(`mcp.json unreadable: ${err.message}`);
  }

  add(
    'no live services',
    live.length === 0,
    live.length
      ? `a live test must not reach: ${live.join('; ')}`
      : 'no MCP server in the app under test reaches outside this machine',
  );

  add('home folder', true, `N8N_WERK_HOME=${paths.home}`, false);

  const buildErrors = logTail(400).filter(l =>
    /Internal server error|error during build|Failed to resolve import|Pre-transform error|\[plugin:|Transform failed/i.test(
      l,
    ),
  );

  add(
    'no build errors',
    buildErrors.length === 0,
    buildErrors.length ? buildErrors.slice(-5).join(' | ') : 'app.log clean',
  );

  const now = checkoutInfo();
  add(
    'checkout since launch',
    true,
    now.head === state.launchedFrom?.head &&
      now.dirty === state.launchedFrom?.dirty
      ? `unchanged (${now.head}, ${now.dirty} dirty)`
      : `launched at ${state.launchedFrom?.head} with ${state.launchedFrom?.dirty} dirty, now ${now.head} with ${now.dirty} (watch mode rebuilds)`,
    false,
  );

  return {ok: checks.every(c => c.pass || !c.required), checks};
}

export function status() {
  const state = readState();
  if (!state) return {ok: true, running: false, stateDir: STATE_DIR};

  return {
    ok: true,
    running: alive(state.app.pid),
    stateDir: STATE_DIR,
    app: {...state.app, alive: alive(state.app.pid)},
    fake: {...state.fake, alive: alive(state.fake.pid)},
    launchedAt: state.launchedAt,
  };
}

export function logs({tail = 60, grep, file = 'app'} = {}) {
  const f = file === 'fake' ? paths.fakeLog : paths.appLog;
  let lines = logTail(100_000, f);

  if (grep) {
    const re = new RegExp(grep, 'i');
    lines = lines.filter(l => re.test(l));
  }

  return {ok: true, file: f, lines: lines.slice(-tail)};
}

export async function cleanup({keepData = false} = {}) {
  const state = readState();
  const left = state ? await stopProcesses(state) : [];

  if (!keepData) wipe();
  if (state)
    writeState({
      ...state,
      app: {...state.app, pid: null},
      fake: {...state.fake, pid: null},
      stoppedAt: new Date().toISOString(),
    });

  return {
    ok: left.length === 0,
    stopped: [state?.app?.pid, state?.fake?.pid].filter(Boolean),
    stillAlive: left,
    removed: keepData ? [] : [paths.data, paths.home, paths.repos],
    ...(existsSync(paths.logs) ? {logs: paths.logs} : {}),
  };
}
