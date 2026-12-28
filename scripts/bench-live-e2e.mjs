#!/usr/bin/env node
// Exhaustive live E2E + host performance benchmark for Boxy across macOS, Linux, and Windows.
// Seeds a realistic heavy dataset (large files, many changed files, many turns/thread, many worktrees,
// deep trees + node_modules, 300 git refs) and drives the REAL built Electron app over CDP while
// measuring boot time, RSS/heap/DOM memory, idle & active CPU, worktree status, thread switching,
// long-thread scroll jank, Changes/Diff panel latency, file indexing/search, and large file reading.
//
// Usage:
//   node scripts/bench-live-e2e.mjs [--dir /tmp/werk-live-bench] [--regen] [--out /tmp/bench-result.json]

import {execFile, execFileSync, spawn} from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {createRequire} from 'node:module';
import {arch, cpus, platform, tmpdir, totalmem} from 'node:os';
import {join, resolve} from 'node:path';
import {performance} from 'node:perf_hooks';
import {setTimeout as delay} from 'node:timers/promises';
import {promisify} from 'node:util';

import {
  appTarget,
  Cdp,
  targets,
} from '../.agents/skills/verify-werk/lib/cdp.mjs';
import {freePort} from '../.agents/skills/verify-werk/lib/state.mjs';

const execFileAsync = promisify(execFile);
const IS_WIN = process.platform === 'win32';
const IS_LINUX = process.platform === 'linux';

const args = process.argv.slice(2);
const regen = args.includes('--regen');
const dirIdx = args.indexOf('--dir');
const outIdx = args.indexOf('--out');
const BASE_DIR = resolve(
  dirIdx >= 0 ? args[dirIdx + 1] : join(tmpdir(), 'werk-live-bench'),
);

const OUT_FILE = outIdx >= 0 ? resolve(args[outIdx + 1]) : null;

const REPOS_DIR = join(BASE_DIR, 'repos');
const DATA_DIR = join(BASE_DIR, 'data');
const THREADS_DIR = join(DATA_DIR, 'threads');
const MARKER = join(BASE_DIR, '.seeded-v1');

// Dataset sizing: heavy real-world workspace
const WORKSPACE_COUNT = 5;
const WS0_WORKTREES = 12;
const OTHER_WORKTREES = 4; // 12 + 4*4 = 28 real git worktrees
const WS0_SOURCE_FILES = 2500;
const WS0_NODE_MODULES_FILES = 1500; // across 300 subdirs to stress watchers & file index
const WS0_MODIFIED_FILES = 80;
const WS0_UNTRACKED_FILES = 40;
const WS0_STAGED_FILES = 20;
const WS0_BIG_DIFF_LINES = 4000;
const WS0_LOOSE_REFS = 300;
const THREADS_PER_PLACE = 6; // ~200+ threads total

function pad(n, w = 3) {
  return String(n).padStart(w, '0');
}

function fakeUuid(prefix, n) {
  return `${prefix}-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
}

async function git(cwd, argv) {
  await execFileAsync('git', argv, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Werk Bench',
      GIT_AUTHOR_EMAIL: 'bench@werk.local',
      GIT_COMMITTER_NAME: 'Werk Bench',
      GIT_COMMITTER_EMAIL: 'bench@werk.local',
    },
  });
}

function makeRichThreadPayload(turns, {includeCodeBlocks = true} = {}) {
  const events = [];
  const baseTs = 1_760_000_000_000;
  let seq = 1;
  const fence = '```';
  const tick = '`';

  for (let t = 1; t <= turns; t++) {
    const ts = baseTs + t * 5000;
    const turnId = `turn-${t}`;
    events.push({
      type: 'turn.started',
      turnId,
      seq: seq++,
      ts,
      text: `Turn ${t}: Refactor module ${t % 40}, check memory usage, and verify diff handling across platforms.`,
    });

    const callId = `call-${t}-1`;
    const filePath = `src/mod-${pad(t % 25, 2)}/file-${pad(t % 100)}.ts`;
    events.push({
      type: 'tool.started',
      turnId,
      seq: seq++,
      ts: ts + 20,
      at: ts + 20,
      callId,
      tool: 'read_file',
      input: {path: filePath},
    });

    events.push({
      type: 'tool.output',
      turnId,
      seq: seq++,
      ts: ts + 30,
      callId,
      chunk:
        `export interface Metrics${t} { rssMb: number; heapMb: number; cpuPct: number; }\n` +
        `export function compute${t}(xs: number[]): number { return xs.reduce((a, b) => a + b, 0); }\n`,
    });

    events.push({
      type: 'tool.finished',
      turnId,
      seq: seq++,
      ts: ts + 40,
      startedAt: ts + 20,
      finishedAt: ts + 40,
      callId,
      ok: true,
      summary: `Read ${filePath}`,
      output: `Read 42 lines from ${filePath}`,
    });

    const md =
      includeCodeBlocks && t % 2 === 0
        ? '### Analysis for turn ' +
          t +
          '\n\nInvestigated the hot path in ' +
          tick +
          filePath +
          tick +
          '.\n\n' +
          fence +
          'typescript\nexport function optimized' +
          t +
          '(items: readonly number[]): number {\n  let total = 0;\n  for (let i = 0; i < items.length; i++) total += items[i];\n  return total;\n}\n' +
          fence +
          '\n\n| Metric | Before | After |\n| --- | --- | --- |\n| Latency | 124ms | 4ms |\n| Heap | 48MB | 6MB |\n'
        : 'Completed step ' +
          t +
          ': verified cache hit rate, reduced allocations, and confirmed cross-platform behavior on macOS, Linux, and Windows.';

    events.push({
      type: 'assistant.delta',
      turnId,
      seq: seq++,
      ts: ts + 60,
      text: md,
    });

    events.push({
      type: 'turn.finished',
      turnId,
      seq: seq++,
      ts: ts + 100,
      status: 'completed',
      usage: {inputTokens: 1800 + t * 10, outputTokens: 420},
    });
  }

  return JSON.stringify({history: [], events});
}

function hasValidBenchMarker(markerPath) {
  if (!existsSync(markerPath)) return false;

  try {
    const parsed = JSON.parse(readFileSync(markerPath, 'utf8'));

    return (
      parsed &&
      typeof parsed === 'object' &&
      (parsed.benchOwner === 'werk-live-e2e' ||
        typeof parsed.megaThreadId === 'string')
    );
  } catch {
    return false;
  }
}

async function seedDataset() {
  const validMarker = hasValidBenchMarker(MARKER);

  if (!regen && validMarker) {
    console.log('[seed] Reusing existing benchmark dataset at', BASE_DIR);

    return JSON.parse(readFileSync(MARKER, 'utf8'));
  }

  const t0 = performance.now();

  if (existsSync(BASE_DIR)) {
    const entries = readdirSync(BASE_DIR);

    if (entries.length > 0 && !validMarker) {
      throw new Error(
        `Refusing to delete non-empty directory without a valid benchmark marker: ${BASE_DIR}`,
      );
    }

    rmSync(BASE_DIR, {recursive: true, force: true});
  }

  mkdirSync(REPOS_DIR, {recursive: true});
  mkdirSync(THREADS_DIR, {recursive: true});

  console.log('[seed] Generating heavy multi-workspace git dataset...');
  const projects = [];
  const threads = [];
  const now = Date.now();
  let threadCounter = 0;
  let megaThreadId = null;
  const heavyThreadIds = [];
  const ws0ChangedPaths = [];

  for (let wsIdx = 0; wsIdx < WORKSPACE_COUNT; wsIdx++) {
    const wsId = fakeUuid('10000000', wsIdx + 1);
    const wsName = wsIdx === 0 ? 'mega-app' : `service-${wsIdx}`;
    const wsRoot = join(REPOS_DIR, wsName);
    const repoPath = join(wsRoot, 'main');
    mkdirSync(repoPath, {recursive: true});

    await git(repoPath, ['init', '-q', '-b', 'main']);
    writeFileSync(join(repoPath, '.gitignore'), 'node_modules/\ndist/\n');
    writeFileSync(join(repoPath, 'README.md'), `# ${wsName}\n`);

    if (wsIdx === 0) {
      // 2,500 source files across 25 modules
      for (let i = 0; i < WS0_SOURCE_FILES; i++) {
        const dir = join(
          repoPath,
          'src',
          `mod-${pad(i % 25, 2)}`,
          `sub-${i % 5}`,
        );

        mkdirSync(dir, {recursive: true});
        writeFileSync(
          join(dir, `file-${pad(i, 4)}.ts`),
          `// Module ${i}\nexport const ID_${i} = ${i};\nexport function fn${i}(x: number) { return x + ${i}; }\n`.repeat(
            4,
          ),
        );
      }

      // Large files: 1.5MB TS file, 2MB JSON file, 1MB minified JS, and 4k-line diff target
      mkdirSync(join(repoPath, 'src', 'generated'), {recursive: true});
      const hugeLines = Array.from(
        {length: 25_000},
        (_, i) =>
          `export const SCHEMA_FIELD_${i} = { id: ${i}, name: "field_${i}", active: ${i % 2 === 0} };`,
      ).join('\n');

      writeFileSync(
        join(repoPath, 'src', 'generated', 'huge-schema.ts'),
        hugeLines + '\n',
      );

      const bigJson = JSON.stringify(
        Array.from({length: 12_000}, (_, i) => ({
          id: i,
          key: `record_${i}`,
          payload: 'x'.repeat(100),
          tags: ['perf', 'bench', `group-${i % 20}`],
        })),
      );

      writeFileSync(
        join(repoPath, 'src', 'generated', 'large-payload.json'),
        bigJson,
      );

      const bigDiffBase = Array.from(
        {length: WS0_BIG_DIFF_LINES},
        (_, i) =>
          `export function line_${i}(v: number): number { return v * ${(i % 7) + 1}; }`,
      ).join('\n');

      writeFileSync(
        join(repoPath, 'src', 'generated', 'big-diff.ts'),
        bigDiffBase + '\n',
      );
    } else {
      for (let i = 0; i < 80; i++) {
        const dir = join(repoPath, 'src', `pkg-${i % 8}`);
        mkdirSync(dir, {recursive: true});
        writeFileSync(
          join(dir, `svc-${pad(i)}.ts`),
          `export const svc${i} = "${wsName}-${i}";\n`,
        );
      }
    }

    await git(repoPath, ['add', '.']);
    await git(repoPath, ['commit', '-q', '-m', 'initial commit']);

    // Add node_modules AFTER commit on ws0 (gitignored, stresses fs.watch & file-index)
    if (wsIdx === 0) {
      for (let i = 0; i < WS0_NODE_MODULES_FILES; i++) {
        const dir = join(repoPath, 'node_modules', `pkg-${pad(i % 300, 3)}`);
        mkdirSync(dir, {recursive: true});
        writeFileSync(
          join(dir, `index-${i % 5}.js`),
          `module.exports = ${i};\n`,
        );
      }

      // Add 300 loose refs under .git/refs/rokura-turns/thread-0/
      const head = (
        await execFileAsync('git', ['rev-parse', 'HEAD'], {cwd: repoPath})
      ).stdout.trim();

      const refsDir = join(
        repoPath,
        '.git',
        'refs',
        'rokura-turns',
        'thread-0',
      );

      mkdirSync(refsDir, {recursive: true});

      for (let r = 0; r < WS0_LOOSE_REFS; r++) {
        writeFileSync(join(refsDir, `turn-${r}`), head + '\n');
      }

      // Create 80 modified + 20 staged + 40 untracked + 1 huge 4k-line diff
      for (let i = 0; i < WS0_MODIFIED_FILES; i++) {
        const rel = `src/mod-${pad(i % 25, 2)}/sub-${i % 5}/file-${pad(i, 4)}.ts`;
        writeFileSync(
          join(repoPath, rel),
          `// Modified ${i}\nexport const ID_${i} = ${i + 1000};\nexport function fn${i}(x: number) { return x * 2 + ${i}; }\n`.repeat(
            5,
          ),
        );

        ws0ChangedPaths.push(rel);
      }

      for (
        let i = WS0_MODIFIED_FILES;
        i < WS0_MODIFIED_FILES + WS0_STAGED_FILES;
        i++
      ) {
        const rel = `src/mod-${pad(i % 25, 2)}/sub-${i % 5}/file-${pad(i, 4)}.ts`;
        writeFileSync(
          join(repoPath, rel),
          `// Staged ${i}\nexport const STAGED_${i} = true;\n`,
        );

        await git(repoPath, ['add', rel]);
        ws0ChangedPaths.push(rel);
      }

      for (let i = 0; i < WS0_UNTRACKED_FILES; i++) {
        const rel = `src/untracked-${pad(i)}.ts`;
        writeFileSync(
          join(repoPath, rel),
          Array.from(
            {length: 60},
            (_, l) => `export const u_${i}_${l} = ${l};`,
          ).join('\n') + '\n',
        );

        ws0ChangedPaths.push(rel);
      }

      const bigDiffMod = Array.from({length: WS0_BIG_DIFF_LINES}, (_, i) =>
        i % 3 === 0
          ? `export function line_${i}(v: number): number { return (v + 1) * ${(i % 9) + 2}; } // updated`
          : `export function line_${i}(v: number): number { return v * ${(i % 7) + 1}; }`,
      ).join('\n');

      writeFileSync(
        join(repoPath, 'src', 'generated', 'big-diff.ts'),
        bigDiffMod + '\n',
      );

      ws0ChangedPaths.push('src/generated/big-diff.ts');
    }

    // Create worktrees with real commits + dirty working trees
    const wtCount = wsIdx === 0 ? WS0_WORKTREES : OTHER_WORKTREES;
    const worktrees = [];

    for (let wtIdx = 0; wtIdx < wtCount; wtIdx++) {
      const wtId = fakeUuid('20000000', wsIdx * 50 + wtIdx + 1);
      const branch = `feat/wt-${pad(wtIdx, 2)}`;
      const wtPath = join(wsRoot, `wt-${pad(wtIdx, 2)}`);
      await git(repoPath, [
        'worktree',
        'add',
        '-q',
        '-b',
        branch,
        wtPath,
        'HEAD',
      ]);

      // Make 1 commit on branch so branch diff has real changes
      writeFileSync(
        join(wtPath, `branch-work-${wtIdx}.ts`),
        `export const branchWt = ${wtIdx};\n`.repeat(40),
      );

      await git(wtPath, ['add', `branch-work-${wtIdx}.ts`]);
      await git(wtPath, ['commit', '-q', '-m', `work on ${branch}`]);

      // Plus dirty unstaged + untracked changes
      writeFileSync(
        join(wtPath, 'README.md'),
        `# ${wsName} (${branch}) dirty\n`,
      );

      writeFileSync(
        join(wtPath, `wip-${wtIdx}.ts`),
        `export const wip = ${wtIdx};\n`,
      );

      worktrees.push({
        id: wtId,
        name: branch,
        createdAt: now - (wsIdx * 30 + wtIdx) * 1000,
        repos: [
          {
            sourceId: fakeUuid('30000000', wsIdx + 1),
            repoRoot: repoPath,
            path: wtPath,
            branch,
            baseBranch: 'main',
          },
        ],
      });
    }

    projects.push({
      id: wsId,
      name: wsName,
      sources: [
        {
          id: fakeUuid('30000000', wsIdx + 1),
          kind: 'folder',
          name: 'main',
          path: repoPath,
        },
      ],
      worktrees,
    });
  }

  // Create thread payload templates (small: 8 turns, heavy: 80 turns, mega: 220 turns)
  const smallPayload = makeRichThreadPayload(8, {includeCodeBlocks: false});
  const heavyPayload = makeRichThreadPayload(80, {includeCodeBlocks: true});
  const megaPayload = makeRichThreadPayload(220, {includeCodeBlocks: true});

  for (let wsIdx = 0; wsIdx < projects.length; wsIdx++) {
    const p = projects[wsIdx];
    const places = [null, ...p.worktrees.map(w => w.id)];

    for (let placeIdx = 0; placeIdx < places.length; placeIdx++) {
      const worktreeId = places[placeIdx];

      for (let t = 0; t < THREADS_PER_PLACE; t++) {
        const idx = threadCounter++;
        const id = fakeUuid('40000000', idx + 1);
        const createdAt = now - (1000 - idx) * 1000;
        const isMega = wsIdx === 0 && placeIdx === 0 && t === 0;
        const isHeavy = wsIdx === 0 && placeIdx <= 1 && t < 5 && !isMega;

        threads.push({
          id,
          projectId: p.id,
          ...(worktreeId ? {worktreeId} : {}),
          title: isMega
            ? 'Mega thread (220 turns, rich code blocks)'
            : isHeavy
              ? `Heavy thread ${idx} (80 turns)`
              : `${p.name} ${worktreeId ? `wt-${pad(placeIdx - 1, 2)}` : 'main'} thread ${t + 1}`,
          createdAt,
          updatedAt: createdAt + (isMega ? 900_000 : 500),
          modelId: 'anthropic:claude-sonnet-4-6',
        });

        writeFileSync(
          join(THREADS_DIR, `${id}.json`),
          isMega ? megaPayload : isHeavy ? heavyPayload : smallPayload,
        );

        if (isMega) megaThreadId = id;
        if (isHeavy) heavyThreadIds.push(id);
      }
    }
  }

  const workspaceJson = {
    version: 3,
    projects,
    threads,
    activeProjectId: projects[0].id,
    activeThreadId: megaThreadId,
  };

  writeFileSync(
    join(DATA_DIR, 'workspace.json'),
    JSON.stringify(workspaceJson),
  );

  const meta = {
    createdAt: new Date().toISOString(),
    seedSeconds: Number(((performance.now() - t0) / 1000).toFixed(2)),
    workspaceCount: projects.length,
    worktreeCount: projects.reduce((a, p) => a + p.worktrees.length, 0),
    threadCount: threads.length,
    ws0Id: projects[0].id,
    ws0RepoPath: projects[0].sources[0].path,
    ws0ChangedCount: ws0ChangedPaths.length,
    ws0ChangedSample: ws0ChangedPaths.slice(0, 60),
    ws0AllChanged: ws0ChangedPaths,
    benchOwner: 'werk-live-e2e',
    megaThreadId,
    heavyThreadIds: heavyThreadIds.slice(0, 8),
    projectIds: projects.map(p => p.id),
  };

  writeFileSync(MARKER, JSON.stringify(meta, null, 2));
  console.log(
    `[seed] Done in ${meta.seedSeconds}s: ${meta.workspaceCount} workspaces, ${meta.worktreeCount} worktrees, ${meta.threadCount} threads, ${meta.ws0ChangedCount} changed files.`,
  );

  return meta;
}

function getProcessTreeMetrics(rootPid) {
  try {
    if (IS_WIN) {
      const psCmd = `
        $all = Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, Name, WorkingSetSize, KernelModeTime, UserModeTime
        $byParent = @{}
        foreach ($p in $all) {
          $pp = [int]$p.ParentProcessId
          $cp = [int]$p.ProcessId
          if (-not $byParent.ContainsKey($pp)) { $byParent[$pp] = @() }
          $byParent[$pp] += $cp
        }
        $seen = New-Object System.Collections.Generic.HashSet[int]
        $queue = New-Object System.Collections.Generic.Queue[int]
        $queue.Enqueue(${rootPid})
        while ($queue.Count -gt 0) {
          $cur = $queue.Dequeue()
          if ($seen.Add($cur) -and $byParent.ContainsKey($cur)) {
            foreach ($ch in $byParent[$cur]) { $queue.Enqueue($ch) }
          }
        }
        $matched = $all | Where-Object { $seen.Contains([int]$_.ProcessId) }
        $rss = ($matched | Measure-Object -Property WorkingSetSize -Sum).Sum
        $cpuTicks = ($matched | ForEach-Object { ([double]$_.KernelModeTime + [double]$_.UserModeTime) } | Measure-Object -Sum).Sum
        [PSCustomObject]@{ count = @($matched).Count; rssBytes = [double]$rss; cpuSec = [double]$cpuTicks / 1e7 } | ConvertTo-Json -Compress
      `;

      const out = execFileSync(
        'powershell.exe',
        ['-NoProfile', '-Command', psCmd],
        {
          encoding: 'utf8',
          timeout: 10000,
        },
      ).trim();

      const obj = JSON.parse(out);

      return {
        processCount: obj.count,
        rssMB: Number((obj.rssBytes / (1024 * 1024)).toFixed(1)),
        cpuSec: Number(obj.cpuSec.toFixed(3)),
      };
    }

    // macOS & Linux: walk process tree via ps
    const out = execFileSync('ps', ['-axo', 'pid=,ppid=,rss=,time='], {
      encoding: 'utf8',
      timeout: 5000,
    });

    const rows = out
      .trim()
      .split('\n')
      .map(line => {
        const parts = line.trim().split(/\s+/);
        if (parts.length < 4) return null;

        return {
          pid: Number(parts[0]),
          ppid: Number(parts[1]),
          rssKB: Number(parts[2]),
          time: parts[3],
        };
      })
      .filter(Boolean);

    const byParent = new Map();
    const byPid = new Map();

    for (const r of rows) {
      byPid.set(r.pid, r);
      if (!byParent.has(r.ppid)) byParent.set(r.ppid, []);
      byParent.get(r.ppid).push(r.pid);
    }

    const seen = new Set();
    const q = [rootPid];

    while (q.length) {
      const cur = q.shift();
      if (seen.has(cur)) continue;
      seen.add(cur);
      for (const ch of byParent.get(cur) ?? []) q.push(ch);
    }

    let rssKB = 0;
    let cpuSec = 0;
    const cpuByPid = new Map();

    const readLinuxProcCpuSec = pid => {
      try {
        const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
        const rparen = stat.lastIndexOf(')');
        if (rparen === -1) return null;
        // Fields after ") " start at index 0 = state (field 3); utime is field 14 (idx 11), stime is field 15 (idx 12).
        const fields = stat
          .slice(rparen + 2)
          .trim()
          .split(/\s+/);

        const utime = Number(fields[11]);
        const stime = Number(fields[12]);
        if (!Number.isFinite(utime) || !Number.isFinite(stime)) return null;

        return (utime + stime) / 100;
      } catch {
        return null;
      }
    };

    const parseTime = t => {
      // formats: MM:SS.cc or HH:MM:SS or DD-HH:MM:SS
      let days = 0;
      let rest = t;

      if (rest.includes('-')) {
        const [d, r] = rest.split('-');
        days = Number(d);
        rest = r;
      }

      const p = rest.split(':').map(Number);
      if (p.length === 3) return days * 86400 + p[0] * 3600 + p[1] * 60 + p[2];
      if (p.length === 2) return days * 86400 + p[0] * 60 + p[1];

      return Number(rest) || 0;
    };

    for (const pid of seen) {
      const r = byPid.get(pid);
      if (!r) continue;
      rssKB += r.rssKB;
      const procCpu = IS_LINUX ? readLinuxProcCpuSec(pid) : null;
      const sec = procCpu ?? parseTime(r.time);
      cpuSec += sec;
      cpuByPid.set(pid, sec);
    }

    return {
      processCount: seen.size,
      rssMB: Number((rssKB / 1024).toFixed(1)),
      cpuSec: Number(cpuSec.toFixed(3)),
      cpuByPid,
    };
  } catch (err) {
    return {processCount: 0, rssMB: 0, cpuSec: 0, error: String(err)};
  }
}

function resolveElectronBinary() {
  const req = createRequire(resolve('apps/desktop/package.json'));
  const bin = req('electron');
  if (typeof bin === 'string' && existsSync(bin)) return bin;
  throw new Error(
    'Electron binary not resolved via createRequire(apps/desktop/package.json)',
  );
}

async function launchElectron(debugPort) {
  const electronBin = resolveElectronBinary();
  const mainEntry = resolve('apps/desktop/out/main/index.js');

  if (!existsSync(mainEntry)) {
    throw new Error(
      `Built main entry not found at ${mainEntry}. Run pnpm desktop:build first.`,
    );
  }

  const electronArgs = [
    mainEntry,
    `--user-data-dir=${DATA_DIR}`,
    `--remote-debugging-port=${debugPort}`,
    '--no-sandbox',
    '--disable-gpu',
  ];

  const env = {
    ...process.env,
    N8N_WERK_SERVER: '1',
    TELEMETRY_DISABLED: '1',
    WERK_TEST: '1',
    WERK_UPDATE_FIRST_CHECK_MS: '600000',
  };

  let child;

  if (IS_LINUX && !process.env.DISPLAY) {
    child = spawn(
      'xvfb-run',
      ['-a', '-s', '-screen 0 1440x900x24', electronBin, ...electronArgs],
      {
        cwd: resolve('.'),
        env,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
  } else {
    child = spawn(electronBin, electronArgs, {
      cwd: resolve('.'),
      env,
      detached: !IS_WIN,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  }

  let logs = '';
  child.stdout.on('data', d => {
    logs = (logs + d.toString()).slice(-8000);
  });

  child.stderr.on('data', d => {
    logs = (logs + d.toString()).slice(-8000);
  });

  const t0 = performance.now();
  const deadline = Date.now() + 90_000;
  let cdp = null;

  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Electron exited early (${child.exitCode}):\n${logs}`);
    }

    const list = await targets(debugPort);
    const target = appTarget(list);

    if (target?.webSocketDebuggerUrl) {
      try {
        cdp = await Cdp.connect(target.webSocketDebuggerUrl);
        // Wait until window.n8nWerk is ready and workspace loads
        const ready = await cdp.evaluate(`(async () => {
          if (!window.n8nWerk?.getAppState) return false;
          const ws = await window.n8nWerk.getAppState();
          return Array.isArray(ws?.workspaces) && ws.workspaces.length > 0;
        })()`);

        if (ready) {
          return {
            child,
            cdp,
            bootMs: performance.now() - t0,
            getLogs: () => logs,
          };
        }

        cdp.close();
        cdp = null;
      } catch {}
    }

    await delay(200);
  }

  child.kill();
  throw new Error(`Timed out waiting for Electron CDP/workspace:\n${logs}`);
}

async function killTree(child) {
  if (!child || child.exitCode !== null) return;

  try {
    if (IS_WIN) {
      execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
      });
    } else {
      try {
        process.kill(-child.pid, 'SIGTERM');
      } catch {
        process.kill(child.pid, 'SIGTERM');
      }

      await delay(1200);

      if (child.exitCode === null) {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          process.kill(child.pid, 'SIGKILL');
        }
      }
    }
  } catch {}
}

async function getRendererMetrics(cdp) {
  await cdp.send('Performance.enable');
  const {metrics} = await cdp.send('Performance.getMetrics');
  const map = Object.fromEntries(metrics.map(m => [m.name, m.value]));

  return {
    jsHeapUsedMB: Number(
      ((map.JSHeapUsedSize ?? 0) / (1024 * 1024)).toFixed(1),
    ),
    jsHeapTotalMB: Number(
      ((map.JSHeapTotalSize ?? 0) / (1024 * 1024)).toFixed(1),
    ),
    domNodes: map.Nodes ?? 0,
    jsEventListeners: map.JSEventListeners ?? 0,
    layoutCount: map.LayoutCount ?? 0,
    recalcStyleCount: map.RecalcStyleCount ?? 0,
  };
}

function stats(arr) {
  if (!arr.length) return {p50: 0, p95: 0, max: 0, avg: 0};
  const s = [...arr].sort((a, b) => a - b);
  const at = q => s[Math.min(s.length - 1, Math.floor(q * s.length))];

  return {
    p50: Number(at(0.5).toFixed(2)),
    p95: Number(at(0.95).toFixed(2)),
    max: Number(s[s.length - 1].toFixed(2)),
    avg: Number((s.reduce((a, b) => a + b, 0) / s.length).toFixed(2)),
  };
}

async function runSuite() {
  const meta = await seedDataset();

  // First boot migrates workspace.json -> Postgres if not yet migrated
  const dbInUse = existsSync(join(DATA_DIR, 'database', 'in-use'));

  if (!dbInUse) {
    console.log('[boot] Initial migration launch (files -> Postgres)...');
    const port0 = await freePort(9400);
    const first = await launchElectron(port0);

    try {
      await first.cdp.evaluate(`(async () => {
        const api = window.n8nWerk;
        let s = await api.getSettings();
        if (!s.models || s.models.length === 0) {
          s = await api.addCredential({
            name: 'Bench Fake',
            providerId: 'custom',
            adapter: 'openai-compatible',
            baseURL: 'http://127.0.0.1:1/v1',
            apiKey: 'fake',
          });
          const cred = s.credentials[0];
          if (cred) {
            s = await api.addModels([{
              kind: 'custom',
              name: 'Bench Model',
              modelId: 'bench-model',
              credentialId: cred.id,
              contextWindow: 200000,
              reasoning: [],
            }]);
            if (s.models[0]) await api.selectModel(s.models[0].id);
          }
        }
        await api.openThread(${JSON.stringify(meta.megaThreadId)});
      })()`);

      await delay(800);
      console.log(
        `[boot] Migration launch ready in ${first.bootMs.toFixed(0)} ms; shutting down for clean cold boot...`,
      );
    } finally {
      first.cdp.close();
      await killTree(first.child);
    }

    await delay(1500);
  }

  console.log(
    '[boot] Measuring clean cold boot on seeded Postgres database...',
  );

  const debugPort = await freePort(9410);
  const app = await launchElectron(debugPort);
  const {child, cdp} = app;

  const report = {
    env: {
      platform: platform(),
      arch: arch(),
      cpus: cpus().length,
      totalMemGB: Number((totalmem() / 1024 ** 3).toFixed(1)),
      node: process.version,
    },
    dataset: {
      workspaces: meta.workspaceCount,
      worktrees: meta.worktreeCount,
      threads: meta.threadCount,
      ws0ChangedFiles: meta.ws0ChangedCount,
    },
    metrics: {},
  };

  try {
    // 1. Cold boot
    report.metrics.coldBootMs = Number(app.bootMs.toFixed(1));
    console.log(`  1. Cold boot: ${report.metrics.coldBootMs} ms`);

    // Ensure a local credential + model exist so onboarding/welcome is bypassed and full Workspace UI renders
    await cdp.evaluate(`(async () => {
      const api = window.n8nWerk;
      let s = await api.getSettings();
      if (!s.models || s.models.length === 0) {
        s = await api.addCredential({
          name: 'Bench Fake',
          providerId: 'custom',
          adapter: 'openai-compatible',
          baseURL: 'http://127.0.0.1:1/v1',
          apiKey: 'fake',
        });
        const cred = s.credentials[0];
        if (cred) {
          s = await api.addModels([{
            kind: 'custom',
            name: 'Bench Model',
            modelId: 'bench-model',
            credentialId: cred.id,
            contextWindow: 200000,
            reasoning: [],
          }]);
          if (s.models[0]) await api.selectModel(s.models[0].id);
        }
      }
    })()`);

    // Ensure mega thread is open so real sidebar + transcript are mounted
    await cdp.evaluate(
      `window.n8nWerk.openThread(${JSON.stringify(meta.megaThreadId)})`,
    );

    await delay(2500);

    // 2. Idle Memory + CPU (sample over 4s)
    const osStart = getProcessTreeMetrics(child.pid);
    const tCpu0 = performance.now();
    await delay(4000);
    const osEnd = getProcessTreeMetrics(child.pid);
    const elapsedSec = (performance.now() - tCpu0) / 1000;
    let deltaCpuSec = 0;

    if (osStart.cpuByPid && osEnd.cpuByPid) {
      for (const [pid, endCpu] of osEnd.cpuByPid) {
        const startCpu = osStart.cpuByPid.get(pid) ?? 0;

        if (endCpu >= startCpu) {
          deltaCpuSec += endCpu - startCpu;
        }
      }
    } else {
      deltaCpuSec = Math.max(0, osEnd.cpuSec - osStart.cpuSec);
    }

    const idleCpuPct = Number(((deltaCpuSec / elapsedSec) * 100).toFixed(1));

    const renIdle = await getRendererMetrics(cdp);
    report.metrics.idle = {
      processCount: osEnd.processCount,
      totalRssMB: osEnd.rssMB,
      idleCpuPct,
      ...renIdle,
    };

    console.log(
      `  2. Idle: RSS=${osEnd.rssMB} MB (${osEnd.processCount} procs), CPU=${idleCpuPct}%, RendererHeap=${renIdle.jsHeapUsedMB} MB, DOM=${renIdle.domNodes}, Listeners=${renIdle.jsEventListeners}`,
    );

    // 3. Worktree status (cold vs warm + all 5 workspaces)
    const wtRes = await cdp.evaluate(`(async () => {
      const api = window.n8nWerk;
      const t0 = performance.now();
      const s1 = await api.getWorktreeStatus(${JSON.stringify(meta.ws0Id)});
      const coldMs = performance.now() - t0;

      const t1 = performance.now();
      await api.getWorktreeStatus(${JSON.stringify(meta.ws0Id)});
      const warmMs = performance.now() - t1;

      const t2 = performance.now();
      await Promise.all(${JSON.stringify(meta.projectIds)}.map(id => api.getWorktreeStatus(id)));
      const allWsMs = performance.now() - t2;

      return {
        coldMs: Number(coldMs.toFixed(1)),
        warmMs: Number(warmMs.toFixed(1)),
        allWsMs: Number(allWsMs.toFixed(1)),
        worktreeEntries: Object.keys(s1?.worktrees ?? {}).length,
      };
    })()`);

    report.metrics.worktreeStatus = wtRes;
    console.log(
      `  3. Worktree status: cold=${wtRes.coldMs}ms, warm=${wtRes.warmMs}ms, all5ws=${wtRes.allWsMs}ms`,
    );

    // 4. Thread switching across 8 heavy threads + GC heap delta
    await cdp.send('HeapProfiler.enable');
    await cdp.send('HeapProfiler.collectGarbage');
    const heapBeforeSwitch = (await getRendererMetrics(cdp)).jsHeapUsedMB;

    const switchTimes = [];

    for (const tid of [...meta.heavyThreadIds, meta.megaThreadId]) {
      const ms = await cdp.evaluate(`(async () => {
        const t0 = performance.now();
        await window.n8nWerk.openThread(${JSON.stringify(tid)});
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        return performance.now() - t0;
      })()`);

      switchTimes.push(ms);
    }

    await cdp.send('HeapProfiler.collectGarbage');
    const afterSwitchRen = await getRendererMetrics(cdp);
    report.metrics.threadSwitch = {
      ...stats(switchTimes),
      heapBeforeMB: heapBeforeSwitch,
      heapAfterMB: afterSwitchRen.jsHeapUsedMB,
      heapDeltaMB: Number(
        (afterSwitchRen.jsHeapUsedMB - heapBeforeSwitch).toFixed(1),
      ),
      domNodesAfter: afterSwitchRen.domNodes,
    };

    console.log(
      `  4. Thread switch (9 heavy/mega): p50=${report.metrics.threadSwitch.p50}ms, p95=${report.metrics.threadSwitch.p95}ms, heapDelta=${report.metrics.threadSwitch.heapDeltaMB}MB`,
    );

    // 5. Long thread scroll (220-turn mega thread) - measure frame times & long tasks
    const scrollRes = await cdp.evaluate(`(async () => {
      // Find main scrollable transcript container
      const candidates = [...document.querySelectorAll('div')].filter(el => {
        const st = getComputedStyle(el);
        return (st.overflowY === 'auto' || st.overflowY === 'scroll') && el.scrollHeight > el.clientHeight + 500;
      }).sort((a, b) => b.scrollHeight - a.scrollHeight);
      const scroller = candidates[0];
      if (!scroller) return {found: false, bodyText: document.body.innerText.slice(0, 200)};

      const frames = [];
      let longTasks = 0;
      let prev = performance.now();
      const maxTop = scroller.scrollHeight - scroller.clientHeight;
      const steps = 40;
      for (let i = 0; i < steps; i++) {
        const frac = i < 20 ? 1 - i / 20 : (i - 20) / 20;
        scroller.scrollTop = Math.floor(maxTop * frac);
        await new Promise(r => requestAnimationFrame(r));
        const now = performance.now();
        const dt = now - prev;
        frames.push(dt);
        if (dt > 50) longTasks++;
        prev = now;
      }
      return {found: true, scrollHeight: scroller.scrollHeight, frames, longTasks};
    })()`);

    report.metrics.longThreadScroll = scrollRes.found
      ? {
          scrollHeight: scrollRes.scrollHeight,
          longTasks: scrollRes.longTasks,
          frameMs: stats(scrollRes.frames),
        }
      : {found: false};

    console.log(
      `  5. Long thread scroll: ${scrollRes.found ? `p95=${report.metrics.longThreadScroll.frameMs.p95}ms, max=${report.metrics.longThreadScroll.frameMs.max}ms, longTasks=${scrollRes.longTasks}` : 'no scroller found: ' + (scrollRes.bodyText || '').replace(/\s+/g, ' ')}`,
    );

    // 6. Git & File Diffs (working tree 141 changed files + branch diffs on worktree)
    const gitDiffRes = await cdp.evaluate(`(async () => {
      const api = window.n8nWerk;
      const ws = await api.getAppState();
      const p0 = ws.workspaces.find(p => p.id === ${JSON.stringify(meta.ws0Id)});
      const mainCheckout = {workspaceId: p0.id, worktreeId: null};
      const wt0Checkout = {workspaceId: p0.id, worktreeId: p0.worktrees[0].id};

      const t0 = performance.now();
      const unstaged = await api.getUnstagedChanges(mainCheckout, []);
      const unstagedMs = performance.now() - t0;

      const t1 = performance.now();
      const staged = await api.getStagedChanges(mainCheckout, []);
      const stagedMs = performance.now() - t1;

      const paths = unstaged.map(u => u.path);
      const t2 = performance.now();
      const diffs = await api.getFileDiffs(${JSON.stringify(meta.megaThreadId)}, paths);
      const unstagedDiffsMs = performance.now() - t2;

      const t3 = performance.now();
      const branchLog = await api.getBranchLog(wt0Checkout, null, null);
      const branchLogMs = performance.now() - t3;

      const branchPaths = Array.from({length: 40}, (_, i) => 'branch-work-0-' + i + '.ts');
      const t4 = performance.now();
      const branchDiffs = await api.getFileDiffs(wt0Checkout, branchPaths, {stage: 'branch', base: 'main'});
      const branchDiffMs = performance.now() - t4;

      const t5 = performance.now();
      const gitState = await api.getGitState(${JSON.stringify(meta.megaThreadId)}, ${JSON.stringify(meta.ws0ChangedSample)});
      const gitStateMs = performance.now() - t5;

      return {
        unstagedCount: unstaged.length,
        stagedCount: staged.length,
        diffsReturned: diffs.length,
        unstagedMs: Number(unstagedMs.toFixed(1)),
        stagedMs: Number(stagedMs.toFixed(1)),
        unstagedDiffsMs: Number(unstagedDiffsMs.toFixed(1)),
        branchLogMs: Number(branchLogMs.toFixed(1)),
        branchDiffMs: Number(branchDiffMs.toFixed(1)),
        gitStateMs: Number(gitStateMs.toFixed(1)),
        branchCommits: branchLog?.commits?.length ?? 0,
        branchDiffCount: branchDiffs.length,
        branchDiffOk: branchDiffs.length === 40 && branchDiffs.every(d => !d.error && d.additions === 40),
      };
    })()`);

    report.metrics.gitAndDiffs = gitDiffRes;
    console.log(
      `  6. Git & Diffs: unstaged(${gitDiffRes.unstagedCount})=${gitDiffRes.unstagedMs}ms, getFileDiffs(${gitDiffRes.diffsReturned})=${gitDiffRes.unstagedDiffsMs}ms, gitState=${gitDiffRes.gitStateMs}ms, branchDiff=${gitDiffRes.branchDiffMs}ms`,
    );

    // 7. File index & search + large file read
    const fileRes = await cdp.evaluate(`(async () => {
      const api = window.n8nWerk;
      const t0 = performance.now();
      const s1 = await api.searchFiles('', 'file-0123');
      const searchColdMs = performance.now() - t0;

      const t1 = performance.now();
      const s2 = await api.searchFiles('', 'huge-schema');
      const searchWarmMs = performance.now() - t1;

      const t2 = performance.now();
      const f = await api.readFile('main/src/generated/huge-schema.ts');
      const readLargeMs = performance.now() - t2;

      return {
        searchColdMs: Number(searchColdMs.toFixed(1)),
        searchWarmMs: Number(searchWarmMs.toFixed(1)),
        searchHits1: s1.length,
        searchHits2: s2.length,
        readLargeMs: Number(readLargeMs.toFixed(1)),
        readLargeChars: f?.text?.length ?? 0,
      };
    })()`);

    report.metrics.files = fileRes;
    console.log(
      `  7. Files: searchCold=${fileRes.searchColdMs}ms, searchWarm=${fileRes.searchWarmMs}ms, readLarge(1.5MB)=${fileRes.readLargeMs}ms (${fileRes.readLargeChars} chars)`,
    );

    // 8. Final process RSS & heap snapshot
    await cdp.send('HeapProfiler.collectGarbage');
    const osFinal = getProcessTreeMetrics(child.pid);
    const renFinal = await getRendererMetrics(cdp);
    report.metrics.finalMemory = {
      processCount: osFinal.processCount,
      totalRssMB: osFinal.rssMB,
      ...renFinal,
    };

    console.log(
      `  8. Final memory: RSS=${osFinal.rssMB} MB (${osFinal.processCount} procs), RendererHeap=${renFinal.jsHeapUsedMB} MB, DOM=${renFinal.domNodes}`,
    );
  } finally {
    cdp.close();
    await killTree(child);
  }

  const json = JSON.stringify(report, null, 2);
  if (OUT_FILE) writeFileSync(OUT_FILE, json);
  console.log('\n=== BENCHMARK JSON ===');
  console.log(json);
}

runSuite().catch(err => {
  console.error('[bench] FAILED:', err);
  process.exit(1);
});
