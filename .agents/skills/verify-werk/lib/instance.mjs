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
import {delimiter, join, resolve} from 'node:path';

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

export function realDataDir({
  platform = process.platform,
  home = homedir(),
  env = process.env,
  exists = existsSync,
} = {}) {
  let appData;
  if (platform === 'darwin')
    appData = join(home, 'Library', 'Application Support');
  else if (platform === 'win32')
    appData = env.APPDATA || join(home, 'AppData', 'Roaming');
  else appData = env.XDG_CONFIG_HOME || join(home, '.config');

  const werk = join(appData, 'Boxy');

  return exists(werk) ? werk : join(appData, 'Boxy');
}

export function prependPath(env, dirs, sep = delimiter) {
  const key = Object.keys(env).find(k => k.toLowerCase() === 'path') ?? 'PATH';
  env[key] = [...dirs, env[key]].filter(Boolean).join(sep);
}

const REAL_DATA = realDataDir();

// oxlint-disable-next-line no-control-regex
const stripAnsi = s => s.replace(/\x1b\[[0-9;]*m/g, '');

export function logTail(lines = 40, file = paths.appLog) {
  try {
    return stripAnsi(readFileSync(file, 'utf8'))
      .split(/\r?\n/)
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
    dirty: git(['status', '--porcelain']).split(/\r?\n/).filter(Boolean).length,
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

  try {
    await cdp.send('Emulation.setFocusEmulationEnabled', {enabled: true});
  } catch (err) {
    cdp.close();
    throw err;
  }

  return cdp;
}

const windowCrashes = () =>
  logTail(Infinity).filter(l => l.includes('Renderer process crashed')).length;

/** Opens a crashed window again, as the user would; the app behind it went on. */
async function reviveWindow(state) {
  const t = appTarget(
    await targets(state.app.debugPort),
    state.app.rendererUrl,
  );

  if (!t) return;
  const cdp = await Cdp.connect(t.webSocketDebuggerUrl);
  await cdp.send('Page.reload', {}, 5000).catch(() => {});
  cdp.close();
}

const READY = `(() => typeof window.n8nWerk === 'object' && (document.querySelector('#root')?.childElementCount ?? 0) > 0)()`;

/** Waits until the app window has rendered and its API is up; returns the connection. */
export async function waitReady(state, timeoutMs = LAUNCH_TIMEOUT, since = 0) {
  const end = Date.now() + timeoutMs;
  let last = 'no window yet';
  let revived = 0;

  while (Date.now() < end) {
    // Chromium itself now and then crashes as a window opens.
    if (windowCrashes() > revived) {
      revived++;
      await reviveWindow(state).catch(() => {});
    }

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

function splitCommandArgs(cmd) {
  const args = [];
  let current = '';
  let quote = null;

  for (const ch of cmd) {
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current) {
        args.push(current);
        current = '';
      }
    } else {
      current += ch;
    }
  }

  if (current) args.push(current);

  return args;
}

function isPostgresExecutable(exe) {
  const base = exe.replaceAll('\\', '/').split('/').pop()?.toLowerCase() ?? '';

  return (
    base === 'postgres' ||
    base === 'postgres.exe' ||
    base === 'postmaster' ||
    base === 'postmaster.exe'
  );
}

function extractPgDataDir(args) {
  for (let i = 1; i < args.length; i++) {
    const arg = args[i];
    if (arg === '-D' || arg === '--pgdata') return args[i + 1] ?? null;
    if (arg.startsWith('-D') && arg.length > 2) return arg.slice(2);
    if (arg.startsWith('--pgdata=')) return arg.slice('--pgdata='.length);
  }

  return null;
}

/**
 * Classifies whether a process command/cwd belongs to PostgreSQL running on `pgDir`.
 * Returns `'owned'`, `'other'`, or `'unknown'` when exact ownership cannot be established.
 */
export function classifyPgProcess({
  argv,
  cmd,
  exe,
  liveCwd,
  pgDir,
  platform = process.platform,
}) {
  const norm = s => {
    const cleaned = s.replaceAll('\\', '/').replace(/\/+$/, '');

    return platform === 'win32' || platform === 'darwin'
      ? cleaned.toLowerCase()
      : cleaned;
  };

  const candidates = [...new Set([pgDir, real(pgDir)])]
    .filter(Boolean)
    .map(norm);

  let parsedArgv = argv ?? null;

  if (!parsedArgv && cmd) {
    if (cmd.includes('\0')) {
      parsedArgv = cmd.split('\0').filter(Boolean);
    } else if (
      cmd.includes('"') ||
      cmd.includes("'") ||
      /^(?:[A-Za-z]:[\\/]|\\\\)/.test(cmd.trim())
    ) {
      parsedArgv = splitCommandArgs(cmd);
    }
  }

  if (parsedArgv?.length) {
    if (!isPostgresExecutable(parsedArgv[0])) return 'other';
    const dataArg = extractPgDataDir(parsedArgv);
    if (!dataArg) return 'unknown';

    return candidates.includes(norm(dataArg)) ? 'owned' : 'other';
  }

  const executable = exe?.trim() || cmd?.trim();

  if (executable && liveCwd) {
    if (!isPostgresExecutable(executable)) return 'other';

    return candidates.includes(norm(liveCwd)) ||
      candidates.includes(norm(real(liveCwd)))
      ? 'owned'
      : 'other';
  }

  return 'unknown';
}

function inspectPgProcess(pid, pgDir) {
  if (process.platform === 'linux') {
    try {
      const cmd = readFileSync(`/proc/${pid}/cmdline`, 'utf8');

      return classifyPgProcess({cmd, pgDir, platform: 'linux'});
    } catch {
      return 'unknown';
    }
  }

  if (process.platform === 'win32') {
    try {
      const cmd = execFileSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `(Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}").CommandLine`,
        ],
        {encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore']},
      ).trim();

      return cmd
        ? classifyPgProcess({cmd, pgDir, platform: 'win32'})
        : 'unknown';
    } catch {
      return 'unknown';
    }
  }

  try {
    const comm = execFileSync('ps', ['-p', String(pid), '-o', 'comm='], {
      encoding: 'utf8',
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();

    if (!comm) return 'unknown';
    if (!isPostgresExecutable(comm)) return 'other';

    const lsofOut = execFileSync(
      'lsof',
      ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'],
      {encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore']},
    );

    const cwdLine = lsofOut.split(/\r?\n/).find(l => l.startsWith('n'));
    const liveCwd = cwdLine ? cwdLine.slice(1) : undefined;

    return classifyPgProcess({exe: comm, liveCwd, pgDir});
  } catch {
    return 'unknown';
  }
}

const PG_SHMEM_HEADER_SIZES = new Set([56, 40]);

export function parsePostmasterShm(pidContent) {
  const lines = pidContent.split(/\r?\n/);
  const pid = Number(lines[0]?.trim());
  const line = lines[6]?.trim();
  if (!Number.isInteger(pid) || pid <= 0 || !line) return null;

  const match = /^(\d+)\s+(\d+)$/.exec(line);
  if (!match) return null;

  const key = Number(match[1]);
  const shmid = Number(match[2]);

  if (
    !Number.isInteger(key) ||
    key <= 0 ||
    !Number.isInteger(shmid) ||
    shmid < 0
  ) {
    return null;
  }

  return {pid, key: key >>> 0, shmid};
}

function removeOrphanedShmSegment(shm) {
  if (
    !shm ||
    !Number.isInteger(shm.pid) ||
    shm.pid <= 0 ||
    !Number.isInteger(shm.shmid) ||
    shm.shmid < 0 ||
    !Number.isInteger(shm.key) ||
    shm.key <= 0 ||
    (process.platform !== 'darwin' && process.platform !== 'linux')
  ) {
    return false;
  }

  const expectedKey = shm.key >>> 0;
  let matched = false;

  try {
    if (process.platform === 'linux') {
      const currentUid =
        typeof process.getuid === 'function' ? process.getuid() : null;

      const out = readFileSync('/proc/sysvipc/shm', 'utf8');

      for (const rawLine of out.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith('key')) continue;
        const parts = line.split(/\s+/);
        if (parts.length < 14) continue;

        const key = Number(parts[0]) >>> 0;
        const id = Number(parts[1]);
        if (id !== shm.shmid || key !== expectedKey) continue;

        const permsStr = String(Number(parts[2]));
        const markedDest = permsStr.length >= 4 && permsStr.startsWith('1');
        const mode = permsStr.slice(-3);
        const segsz = Number(parts[3]);
        const cpid = Number(parts[4]);
        const lpid = Number(parts[5]);
        const nattch = Number(parts[6]);
        const uid = Number(parts[7]);
        const dtime = Number(parts[12]);

        matched =
          currentUid !== null &&
          uid === currentUid &&
          nattch === 0 &&
          PG_SHMEM_HEADER_SIZES.has(segsz) &&
          mode === '600' &&
          dtime > 0 &&
          !markedDest &&
          cpid === shm.pid &&
          !alive(cpid) &&
          (lpid <= 0 || !alive(lpid));

        break;
      }
    } else {
      const out = execFileSync('ipcs', ['-ma'], {
        encoding: 'utf8',
        timeout: 2000,
        stdio: ['ignore', 'pipe', 'ignore'],
      });

      for (const rawLine of out.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line.startsWith('m ')) continue;
        const parts = line.split(/\s+/);
        if (parts.length < 14) continue;

        const id = Number(parts[1]);
        const key = Number.parseInt(parts[2] ?? '', 16) >>> 0;
        if (id !== shm.shmid || key !== expectedKey) continue;

        const mode = parts[3] ?? '';
        const nattch = Number(parts[8]);
        const segsz = Number(parts[9]);
        const cpid = Number(parts[10]);
        const lpid = Number(parts[11]);
        const dtime = parts[13] ?? '';

        matched =
          nattch === 0 &&
          PG_SHMEM_HEADER_SIZES.has(segsz) &&
          mode === '--rw-------' &&
          !mode.startsWith('D') &&
          dtime !== '' &&
          dtime !== 'no-entry' &&
          cpid === shm.pid &&
          !alive(cpid) &&
          (lpid <= 0 || !alive(lpid));

        break;
      }
    }

    if (!matched) return false;
    execFileSync('ipcrm', ['-m', String(shm.shmid)], {
      timeout: 2000,
      stdio: 'ignore',
    });

    return true;
  } catch {
    return false;
  }
}

function sandboxPgStatus() {
  const pgDir = join(paths.data, 'embedded-pg');
  let pid;
  let shm = null;

  try {
    const content = readFileSync(join(pgDir, 'postmaster.pid'), 'utf8');
    const lines = content.split(/\r?\n/);
    const parsed = Number(lines[0]?.trim());
    const recordedDir = lines[1]?.trim();

    const norm = s => {
      const cleaned = s.replaceAll('\\', '/').replace(/\/+$/, '');

      return process.platform === 'win32' || process.platform === 'darwin'
        ? cleaned.toLowerCase()
        : cleaned;
    };

    const recordedDirMatches =
      Boolean(recordedDir) &&
      (norm(recordedDir) === norm(pgDir) ||
        norm(real(recordedDir)) === norm(real(pgDir)));

    if (recordedDirMatches) shm = parsePostmasterShm(content);
    if (Number.isInteger(parsed) && parsed > 0) pid = parsed;
  } catch {
    return {status: 'none', shm: null};
  }

  if (!pid || !alive(pid)) return {status: 'none', shm};

  return {status: inspectPgProcess(pid, pgDir), pid, shm};
}

function killGroup(pid, signal) {
  if (process.platform === 'win32') {
    const treeKill = force => {
      const args = ['/pid', String(pid), '/T'];
      if (force) args.push('/F');
      execFileSync('taskkill', args, {stdio: 'ignore'});
    };

    try {
      treeKill(signal === 'SIGKILL');
    } catch {
      if (signal !== 'SIGKILL') {
        try {
          treeKill(true);
        } catch {}
      }
      // Do not fall back to killing only the parent PID on Windows: that would hide orphaned
      // child processes (Electron/PostgreSQL) from the alive check.
    }

    return;
  }

  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {}
  }
}

/** Stops only the processes recorded in state.json (and the sandbox's verified embedded Postgres if still running). */
export async function stopProcesses(state) {
  // Dead pids are skipped: the OS may have handed them to someone else's process since.
  const pids = [state?.app?.pid, state?.fake?.pid].filter(
    pid => pid && alive(pid),
  );

  // Send PostgreSQL fast shutdown (SIGINT) to our verified sandbox postgres before SIGTERM/SIGKILL hits
  // the process group. PostgreSQL treats SIGTERM as smart shutdown (waiting forever for open clients),
  // so escalating to SIGKILL would otherwise leak its 56-byte System V shared memory segment on macOS.
  const pgBefore = sandboxPgStatus();

  if (pgBefore.status === 'owned') {
    if (process.platform === 'win32') killGroup(pgBefore.pid, 'SIGTERM');
    else {
      try {
        process.kill(pgBefore.pid, 'SIGINT');
      } catch {}
    }
  }

  for (const pid of pids) killGroup(pid, 'SIGTERM');
  for (let i = 0; i < 20 && pids.some(alive); i++) await sleep(250);

  // If the dev process group needs SIGKILL, give our owned postgres a final chance to exit cleanly first.
  if (
    pids.some(alive) &&
    pgBefore.status === 'owned' &&
    alive(pgBefore.pid) &&
    process.platform !== 'win32'
  ) {
    try {
      process.kill(pgBefore.pid, 'SIGINT');
    } catch {}

    for (let i = 0; i < 12 && alive(pgBefore.pid); i++) await sleep(250);
  }

  for (const pid of pids.filter(alive)) killGroup(pid, 'SIGKILL');
  await sleep(200);

  const left = pids.filter(alive);
  const pg = sandboxPgStatus();

  if (pg.status === 'owned') {
    if (process.platform === 'win32') killGroup(pg.pid, 'SIGTERM');
    else {
      try {
        process.kill(pg.pid, 'SIGINT');
      } catch {}
    }

    for (let i = 0; i < 20 && alive(pg.pid); i++) await sleep(250);

    if (alive(pg.pid)) {
      killGroup(pg.pid, 'SIGKILL');
      await sleep(200);
    }

    if (alive(pg.pid) && !left.includes(pg.pid)) left.push(pg.pid);
  } else if (pg.status === 'unknown' && !left.includes(pg.pid)) {
    // Ownership cannot be verified: never signal an unverified PID, and keep the sandbox intact.
    left.push(pg.pid);
  }

  const shm = pg.shm ?? pgBefore.shm;

  if (shm && (!pg.pid || !alive(pg.pid))) {
    removeOrphanedShmSegment(shm);
  }

  return left;
}

/** Kills the app with no chance to save, as a crash or a force quit does. Its data and its Postgres stay. */
export async function forceQuit() {
  const pid = readState()?.app?.pid;
  if (!pid || !alive(pid)) throw new WerkctlError('the app is not running');
  killGroup(pid, 'SIGKILL');
  for (let i = 0; i < 20 && alive(pid); i++) await sleep(100);

  return {ok: true, killed: pid};
}

/** Quits the app as the user does, so it can put its work away first. Its data stays. */
export async function quit() {
  const pid = readState()?.app?.pid;
  if (!pid || !alive(pid)) throw new WerkctlError('the app is not running');
  const main = execFileSync('ps', ['-axo', 'pid=,command='], {encoding: 'utf8'})
    .split('\n')
    .find(
      line =>
        line.includes(`--user-data-dir=${paths.data}`) &&
        !line.includes('--type=') &&
        !/dev\.mjs|electron-vite|cli\.js/.test(line),
    );

  if (!main) throw new WerkctlError('no main process of the app found');
  const app = Number.parseInt(main, 10);
  process.kill(app, 'SIGTERM');
  for (let i = 0; i < 150 && alive(app); i++) await sleep(100);
  if (alive(app)) throw new WerkctlError('the app did not quit');
  killGroup(pid, 'SIGKILL');

  return {ok: true, quit: app};
}

function wipe() {
  for (const dir of [paths.data, paths.home, paths.repos, paths.fakeDir])
    rmSync(dir, {recursive: true, force: true, maxRetries: 5, retryDelay: 100});
}

/** Starts the fake model and the dev build, waits for the window. Seeding is done by the caller. */
export async function launch({fresh = false, show = false, script} = {}) {
  const previous = readState();

  if (previous?.app?.pid && alive(previous.app.pid)) {
    const report = await doctor().catch(e => ({ok: false, error: e.message}));
    if (report.ok)
      return {ok: true, already: true, state: previous, doctor: report};
  }

  const left = await stopProcesses(previous ?? {});

  if (left.length > 0) {
    throw new WerkctlError(
      `could not stop previous sandbox processes (pids: ${left.join(', ')}); refusing to launch`,
      {stillAlive: left},
    );
  }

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
      ...(script ? ['--script', resolve(script)] : []),
    ],
    {
      detached: true,
      windowsHide: true,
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
  prependPath(env, [
    join(desktop, 'node_modules', '.bin'),
    join(CHECKOUT, 'node_modules', '.bin'),
  ]);

  env.N8N_WERK_HOME = paths.home;
  env.N8N_WERK_DEV_PG_DIR = join(paths.data, 'embedded-pg');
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
    {
      cwd: desktop,
      env,
      detached: true,
      windowsHide: true,
      stdio: ['ignore', log, log],
    },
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

  const realSettingsPath = join(REAL_DATA, 'settings.json');

  try {
    const realSettings = readFileSync(realSettingsPath, 'utf8');
    realTouched =
      realSettings.includes(`127.0.0.1:${state.fake.port}`) ||
      realSettings.includes('"fake-main"');
  } catch {}

  add(
    'your data untouched',
    !realTouched,
    realTouched
      ? `${realSettingsPath} mentions the fake model`
      : `no fake model in ${realSettingsPath}`,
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
  const shouldWipe = !keepData && left.length === 0;

  if (shouldWipe) wipe();
  if (state)
    writeState({
      ...state,
      app: {
        ...state.app,
        pid: left.includes(state.app?.pid) ? state.app.pid : null,
      },
      fake: {
        ...state.fake,
        pid: left.includes(state.fake?.pid) ? state.fake.pid : null,
      },
      stoppedAt: new Date().toISOString(),
    });

  return {
    ok: left.length === 0,
    stopped: [state?.app?.pid, state?.fake?.pid].filter(
      pid => pid && !left.includes(pid),
    ),
    stillAlive: left,
    removed: shouldWipe ? [paths.data, paths.home, paths.repos] : [],
    ...(existsSync(paths.logs) ? {logs: paths.logs} : {}),
  };
}
