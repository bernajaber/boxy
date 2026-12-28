/**
 * Replays recall over real threads: for every message the user sent, which memory entries today's scoring would have
 * brought up. Reads the app's data folder and writes nothing to it.
 *
 *   pnpm memory:replay                     the summary, and a sample of messages with what was recalled
 *   pnpm memory:replay --sample 60         a bigger sample (0 for none)
 *   pnpm memory:replay --app-text          also score messages the app wrote (retry, continue), to see what they add
 *   pnpm memory:replay --steps             the agent's commands and tool calls instead of the user's messages
 *   pnpm memory:replay --data <folder>     another data folder (default: the installed app's)
 *   pnpm memory:replay --out <file.jsonl>  every message with its recalls, one per line, for judging by hand
 *   pnpm memory:replay --plain             without what the app adds to word matching (everyday words, packages,
 *                                          moments), to see what those change
 *
 * What to read off it without labels: how many messages recall anything, and which entries come up for many
 * unrelated messages (an entry recalled in a third of all threads is matching on common words, not on its subject).
 */
import {existsSync, readFileSync, writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';

import {
  callsSubject,
  commandWords,
  messageWords,
  momentsOf,
  placesIn,
  RECALL_PER_STEP,
  recallMemory,
  searchWords,
} from '@n8n-werk/core';
import type {MemoryCall} from '@n8n-werk/core';
import type {CoreEvent, MemoryEntry} from '@n8n-werk/protocol';

import {strengthOf} from '../src/memory-watch/evidence';

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(`--${name}`);

const option = (name: string) => {
  const i = args.indexOf(`--${name}`);

  return i >= 0 ? args[i + 1] : undefined;
};

const werkDir = join(homedir(), 'Library', 'Application Support', 'Boxy');
const dataDir =
  option('data') ??
  (existsSync(werkDir)
    ? werkDir
    : join(homedir(), 'Library', 'Application Support', 'n8n Loop'));

const sampleSize = Number(option('sample') ?? 25);
const appText = flag('app-text');
const steps = flag('steps');
const plain = flag('plain');

interface WorkspaceFile {
  workspaces: {
    id: string;
    name: string;
    sources?: {repo?: {remote?: string}}[];
  }[];
  threads: {id: string; workspaceId: string; title?: string}[];
}

const read = <T>(file: string, fallback: T): T => {
  try {
    return JSON.parse(readFileSync(join(dataDir, file), 'utf8')) as T;
  } catch {
    return fallback;
  }
};

if (!existsSync(join(dataDir, 'workspace.json'))) {
  console.error(`No workspace.json in ${dataDir}`);
  process.exit(1);
}

const workspace = read<WorkspaceFile>('workspace.json', {
  workspaces: [],
  threads: [],
});

const entries = read<{entries: MemoryEntry[]}>('memory/memory.json', {
  entries: [],
}).entries;

const tallies = read<{
  entries: Record<string, Parameters<typeof strengthOf>[0]>;
}>('memory/evidence.json', {entries: {}}).entries;

const now = Date.now();
const strength = (id: string) => strengthOf(tallies[id], now);

/** The entries a project's threads read: the user's, its repositories', its own, and every outside system's. */
function entriesFor(workspaceId: string): MemoryEntry[] {
  const remotes = new Set(
    (
      workspace.workspaces.find(p => p.id === workspaceId)?.sources ?? []
    ).flatMap(s => (s.repo?.remote ? [s.repo.remote] : [])),
  );

  return entries.filter(
    e =>
      e.scope.kind === 'user' ||
      e.scope.kind === 'system' ||
      (e.scope.kind === 'repo' && remotes.has(e.scope.remote)) ||
      (e.scope.kind === 'workspace' && e.scope.workspaceId === workspaceId),
  );
}

interface Row {
  thread: string;
  project: string;
  message: string;
  app: boolean;
  recalled: {
    id: string;
    text: string;
    score: number;
    shared: string[];
    cover: number;
    focus: number;
  }[];
}

const rows: Row[] = [];

/** As the app counts them: words in at least 15% of threads' messages, or commands, are everyday. */
const usual = (() => {
  const counts = {
    turn: new Map<string, number>(),
    step: new Map<string, number>(),
  };

  const threads = {turn: 0, step: 0};

  for (const meta of workspace.threads) {
    const events =
      read<{events?: CoreEvent[]}>(join('threads', `${meta.id}.json`), {})
        .events ?? [];

    const seen = {turn: new Set<string>(), step: new Set<string>()};

    for (const e of events) {
      if (e.type === 'turn.started' && !e.intent)
        for (const w of searchWords(e.text)) seen.turn.add(w);
      if (e.type === 'tool.started' && e.input !== undefined)
        for (const w of searchWords(
          callsSubject([{tool: e.tool, input: e.input}]).text,
        ))
          seen.step.add(w);
    }

    for (const k of ['turn', 'step'] as const) {
      if (!seen[k].size) continue;
      threads[k]++;
      for (const w of seen[k]) counts[k].set(w, (counts[k].get(w) ?? 0) + 1);
    }
  }

  const of = (k: 'turn' | 'step') =>
    [...counts[k]].flatMap(([w, n]) => (n / threads[k] >= 0.15 ? [w] : []));

  return {turn: of('turn'), step: of('step')};
})();

for (const meta of workspace.threads) {
  const file = join('threads', `${meta.id}.json`);
  const events = read<{events?: CoreEvent[]}>(file, {}).events ?? [];
  const pool = entriesFor(meta.workspaceId);
  const project =
    workspace.workspaces.find(p => p.id === meta.workspaceId)?.name ?? '?';

  // As in a thread: an entry is told once, and what the context shows in full is never recalled.
  const told = new Set<string>();
  const words = steps
    ? commandWords(plain ? [] : usual.step)
    : messageWords(plain ? [] : usual.turn);

  for (const event of events) {
    if (steps) {
      // A call is started once while it's being written, without input, and again when it runs.
      if (event.type !== 'tool.started' || event.input === undefined) continue;
      const full = callsSubject([{tool: event.tool, input: event.input}]);
      const subject = plain
        ? {text: full.text, systems: full.systems}
        : {...full, everyday: words.everyday};

      if (!full.text && !full.systems.length && !full.moments.length) continue;
      const recalled = recallMemory({
        entries: pool,
        ...subject,
        strength,
        exclude: e =>
          Boolean(e.pinned || e.core || e.kind === 'goal') || told.has(e.id),
        limit: RECALL_PER_STEP,
      });

      if (full.text) words.add(full.text);
      for (const r of recalled) told.add(r.entry.id);
      rows.push({
        thread: meta.id,
        project,
        message:
          full.text ||
          (full.systems.length
            ? `(a tool of ${full.systems.join(', ')})`
            : `(${full.moments.join(', ')})`),
        app: false,
        recalled: recalled.map(r => ({
          id: r.entry.id,
          text: r.entry.text,
          score: Math.round(r.score * 100) / 100,
          shared: r.shared,
          cover: Math.round(r.cover * 100) / 100,
          focus: Math.round(r.focus * 100) / 100,
        })),
      });

      continue;
    }

    if (event.type !== 'turn.started' && event.type !== 'turn.steered')
      continue;
    const app = event.type === 'turn.started' && Boolean(event.intent);
    if (app && !appText) continue;

    const recalled = recallMemory({
      entries: pool,
      text: event.text,
      context: meta.title ?? '',
      ...(!plain && {
        everyday: words.everyday,
        places: placesIn(event.text),
        moments: momentsOf([], event.text),
      }),
      strength,
      exclude: e =>
        Boolean(e.pinned || e.core || e.kind === 'goal') || told.has(e.id),
    });

    words.add(event.text);
    for (const r of recalled) told.add(r.entry.id);
    rows.push({
      thread: meta.id,
      project,
      message: event.text,
      app,
      recalled: recalled.map(r => ({
        id: r.entry.id,
        text: r.entry.text,
        score: Math.round(r.score * 100) / 100,
        shared: r.shared,
        cover: Math.round(r.cover * 100) / 100,
        focus: Math.round(r.focus * 100) / 100,
      })),
    });
  }
}

const withRecall = rows.filter(r => r.recalled.length);
const threads = new Set(rows.map(r => r.thread));
const perEntry = new Map<string, {text: string; threads: Set<string>}>();

for (const r of withRecall)
  for (const e of r.recalled) {
    const t = perEntry.get(e.id) ?? {text: e.text, threads: new Set()};
    t.threads.add(r.thread);
    perEntry.set(e.id, t);
  }

const pct = (a: number, b: number) =>
  b ? `${Math.round((100 * a) / b)}%` : '-';

const short = (s: string, n: number) => {
  const one = s.replace(/\s+/g, ' ').trim();

  return one.length > n ? `${one.slice(0, n)}…` : one;
};

console.log(`Data: ${dataDir}`);
console.log(
  `${entries.filter(e => e.status === 'active').length} active entries (${entries.filter(e => e.cues?.length).length} with cues), ${threads.size} threads, ${rows.length} messages${appText ? ' (app-written included)' : ''}`,
);

console.log(
  `Messages that recalled something: ${withRecall.length} (${pct(withRecall.length, rows.length)}), ${withRecall.reduce((n, r) => n + r.recalled.length, 0)} recalls in all`,
);

console.log(
  `Entries ever recalled: ${perEntry.size} of ${entries.filter(e => e.status === 'active').length}`,
);

console.log(
  '\nRecalled in the most threads (many unrelated threads means it matches on common words):',
);

for (const [, t] of [...perEntry]
  .sort((a, b) => b[1].threads.size - a[1].threads.size)
  .slice(0, 12))
  console.log(
    `  ${String(t.threads.size).padStart(3)} threads (${pct(t.threads.size, threads.size)})  ${short(t.text, 110)}`,
  );

if (sampleSize > 0) {
  // Evenly spaced through the recalls, so the same sample comes back from one run to the next.
  const step = Math.max(1, Math.floor(withRecall.length / sampleSize));
  console.log(
    `\nSample (every ${step}${step === 1 ? 'st' : 'th'} message with a recall):`,
  );

  for (let i = 0; i < withRecall.length; i += step) {
    const r = withRecall[i]!;
    console.log(
      `\n[${r.project}]${r.app ? ' (app-written)' : ''} ${short(r.message, 200)}`,
    );

    for (const e of r.recalled)
      console.log(
        `    ${e.score.toFixed(2)}  ${short(e.text, 130)}\n          shares ${e.shared.join(', ')} (${Math.round(e.cover * 100)}% of the entry, ${Math.round(e.focus * 100)}% of the message)`,
      );
  }
}

// What memory's own model calls cost, from the log the app keeps of them.
const callsFile = join(dataDir, 'memory', 'calls.jsonl');
const calls = (existsSync(callsFile) ? readFileSync(callsFile, 'utf8') : '')
  .split('\n')
  .filter(Boolean)
  .flatMap(l => {
    try {
      return [JSON.parse(l) as MemoryCall];
    } catch {
      return [];
    }
  });

if (calls.length) {
  console.log(`\nMemory's model calls (${calls.length} recorded):`);
  const kinds = new Map<string, MemoryCall[]>();
  for (const c of calls) kinds.set(c.kind, [...(kinds.get(c.kind) ?? []), c]);

  for (const [kind, cs] of kinds) {
    const ms = cs.map(c => c.ms).sort((a, b) => a - b);
    const sum = (f: (c: MemoryCall) => number) =>
      cs.reduce((n, c) => n + f(c), 0);

    console.log(
      `  ${kind.padEnd(10)} ${String(cs.length).padStart(5)} calls, ${cs.filter(c => !c.ok).length} failed, ${Math.round(sum(c => c.inputTokens) / 1000)}k in / ${Math.round(sum(c => c.outputTokens) / 1000)}k out, p50 ${(ms[Math.floor(ms.length / 2)]! / 1000).toFixed(1)}s`,
    );
  }
}

const out = option('out');

if (out) {
  writeFileSync(out, rows.map(r => JSON.stringify(r)).join('\n'));
  console.log(`\nWrote ${rows.length} messages to ${out}`);
}
