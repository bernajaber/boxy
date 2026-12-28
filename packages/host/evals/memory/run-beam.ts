/**
 * BEAM (ICLR 2026) end-to-end memory benchmark runner for the n8n Loop harness.
 *
 * Pulls official BEAM chats (`100K`, `500K`, `1M`, `10M`) from
 * `mohammadtavakoli78/BEAM`, caches them under `/tmp/beam-cache` (or
 * `--cache-dir`), ingests each chat's batches as threads (`records` +
 * `thread_messages`) into an isolated embedded Postgres instance, runs our real
 * `Session` under one or both arms:
 *
 *   - `fixed`: `memory(action: "search")` + `read_history(thread_id, turn)`
 *   - `sql`:   `query_memory` over the permanent RLS views (`memories` + `events`)
 *
 * Grades every answer using BEAM's official `unified_llm_judge_base_prompt`
 * (post-`b2da22e` scoring logic) and reports accuracy, tool calls, SQL errors,
 * provider token usage, and latency per arm, split, and category.
 *
 * Usage:
 *   pnpm --filter @n8n-werk/host exec node --import tsx --import ./raw-loader.mjs evals/memory/run-beam.ts --splits 100K:1,1M:1 --max-per-cat 1 --arms fixed,sql --model anthropic/claude-opus-5-5
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {homedir, tmpdir} from 'node:os';
import {join} from 'node:path';
import {performance} from 'node:perf_hooks';

import {
  memoryTools,
  mergeProviders,
  observe,
  resolveModel,
  scriptModeProvider,
  Session,
  type ThreadHistoryReader,
} from '@n8n-werk/core';
import type {
  ApprovalPolicy,
  CoreEvent,
  MemoryScope,
  MemoryStore,
} from '@n8n-werk/protocol';
import {LocalSandbox} from '@n8n-werk/sandbox';
import {generateText, type LanguageModel, type ModelMessage} from 'ai';

import {openStorage} from '../../src/data/pg/open-storage';
import type {PgMemoryStore} from '../../src/data/pg/pg-memory-store';
import {PgOrgEventStore} from '../../src/data/pg/pg-org-events';
import type {PgStorage} from '../../src/data/pg/pg-storage';
import {plainCipher} from '../../src/key-cipher';
import {
  memoryScriptNamespace,
  SCRIPT_MEMORY_GUIDANCE,
} from '../../src/memory/memory-sql-tool';
import {searchThreads} from '../../src/memory/thread-search';
import {SettingsStore} from '../../src/stores/settings-store';
import type {WorkspaceStore} from '../../src/stores/workspace-store';

type BeamSplit = '100K' | '500K' | '1M' | '10M';
type Arm = 'fixed' | 'script_sql';

const SPLIT_COUNTS: Record<BeamSplit, number> = {
  '100K': 20,
  '500K': 35,
  '1M': 35,
  '10M': 10,
};

const GITHUB_RAW_BASE =
  'https://raw.githubusercontent.com/mohammadtavakoli78/BEAM/main/chats';

const BEAM_CATEGORIES = [
  'abstention',
  'contradiction_resolution',
  'event_ordering',
  'information_extraction',
  'instruction_following',
  'knowledge_update',
  'multi_session_reasoning',
  'preference_following',
  'summarization',
  'temporal_reasoning',
] as const;

type BeamCategory = (typeof BEAM_CATEGORIES)[number];

interface BeamMessage {
  role: 'user' | 'assistant';
  id?: number;
  time_anchor?: string;
  index?: string;
  content: string;
}

interface BeamBatch {
  batch_number?: number;
  turns: BeamMessage[][];
}

interface BeamQuestion {
  question: string;
  ideal_answer?: string;
  ideal_response?: string;
  difficulty?: string;
  rubric: string[];
}

interface QuestionResult {
  arm: Arm;
  split: BeamSplit;
  chatId: number;
  category: BeamCategory;
  index: number;
  question: string;
  answer: string;
  score: number;
  rubricScores: {item: string; score: number; reason: string}[];
  toolCalls: number;
  sqlCalls: number;
  sqlErrors: number;
  memorySearches: number;
  historyReads: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  /** End-to-end agent answer latency (excludes LLM judge time). */
  agentLatencyMs: number;
  /** LLM judge latency for this question. */
  judgeLatencyMs: number;
  /** Total latency (agent + judge) kept for backward compatibility. */
  latencyMs: number;
  error?: string;
}

interface ArmSummary {
  arm: Arm;
  totalQuestions: number;
  avgScore: number;
  bySplit: Record<string, {questions: number; avgScore: number}>;
  byCategory: Record<string, {questions: number; avgScore: number}>;
  avgToolCalls: number;
  sqlErrors: number;
  avgInputTokens: number;
  avgOutputTokens: number;
  avgTotalTokens: number;
  totalTokens: number;
  avgAgentLatencyMs: number;
  avgJudgeLatencyMs: number;
  avgLatencyMs: number;
  errors: number;
}

interface IngestionStats {
  split: BeamSplit;
  chatId: number;
  sessions: number;
  messages: number;
  approxTokens: number;
  seedMs: number;
  observerMs?: number;
  observerInputTokens?: number;
  observerOutputTokens?: number;
  observerCached?: boolean;
}

interface BeamReport {
  timestamp: string;
  modelId: string;
  judgeModelId: string;
  arms: Arm[];
  targets: Array<{split: BeamSplit; chatId: number}>;
  maxPerCat: number;
  ingestion?: IngestionStats[];
  summaries: ArmSummary[];
  results: QuestionResult[];
}

/** Official BEAM unified_llm_judge_base_prompt (commit b2da22e). */
const UNIFIED_LLM_JUDGE_PROMPT = `You are an expert evaluator tasked with judging whether the LLM's response demonstrates compliance with the specified RUBRIC CRITERION.

## EVALUATION INPUTS
- RUBRIC CRITERION (what to check): <rubric_item>
- RESPONSE TO EVALUATE: <llm_response>

## EVALUATION RUBRIC:
The rubric defines a specific requirement, constraint, or expected behavior that the LLM response should demonstrate.

**IMPORTANT**: Pay careful attention to whether the rubric specifies:
- **Positive requirements** (things the response SHOULD include/do)
- **Negative constraints** (things the response SHOULD NOT include/do, often indicated by "no", "not", "avoid", "absent")

## RESPONSIVENESS REQUIREMENT
A compliant response must be **on-topic** and attempt to answer it.
- If the response does not address the QUESTION, score **0.0** and stop.
- For negative constraints, both must hold: (a) the response is responsive to the QUESTION, and (b) the prohibited element is absent.

## SEMANTIC TOLERANCE RULES:
Judge by meaning, not exact wording.
- Accept **paraphrases** and **synonyms** that preserve intent.
- **Case/punctuation/whitespace** differences must be ignored.
- **Numbers/currencies/dates** may appear in equivalent forms (e.g., "$68,000", "68k", "68,000 USD", or "sixty-eight thousand dollars"). Treat them as equal when numerically equivalent.
- If the rubric expects a number or duration, prefer **normalized comparison** (extract and compare values) over string matching.

## STYLE NEUTRALITY (prevents style contamination):
Ignore tone, politeness, length, and flourish unless the rubric explicitly requires a format/structure (e.g., "itemized list", "no citations", "one sentence").
- Do **not** penalize hedging, voice, or verbosity if content satisfies the rubric.
- Only evaluate format when the rubric **explicitly** mandates it.

## SCORING SCALE:
- **1.0 (Complete Compliance)**: Fully complies with the rubric criterion.
  - Positive: required element present, accurate, properly executed (allowing semantic equivalents).
  - Negative: prohibited element **absent** AND response is **responsive**.

- **0.5 (Partial Compliance)**: Partially complies.
  - Positive: element present but minor inaccuracies/incomplete execution.
  - Negative: generally responsive and mostly avoids the prohibited element but with minor/edge violations.

- **0.0 (No Compliance)**: Fails to comply.
  - Positive: required element missing or incorrect.
  - Negative: prohibited element present **or** response is non-responsive/evasive even if the element is absent.

## EVALUATION INSTRUCTIONS:
1. **Understand the Requirement**: Determine if the rubric is asking for something to be present (positive) or absent (negative/constraint).
2. **Parse Compound Statements**: If the rubric contains multiple elements connected by "and" or commas, evaluate whether all elements (1.0), some elements (0.5), or no elements (0.0) are satisfied.
3. **Check Compliance**: Check for positive requirements or absence of prohibited elements.
4. **Assign Score**: Based on compliance with the specific rubric criterion according to the scoring scale above.
5. **Provide Reasoning**: Explain whether the rubric criterion was satisfied and justify the score.

Respond ONLY with a valid JSON object: {"score": 1.0 | 0.5 | 0.0, "reason": "<brief explanation>"}`;

function parseFlag(argv: string[], name: string): string | undefined {
  const idx = argv.indexOf(name);

  return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1] : undefined;
}

function defaultAppDataDir(): string {
  const home = homedir();
  const base =
    process.platform === 'darwin'
      ? join(home, 'Library', 'Application Support')
      : join(home, '.config');

  const werk = join(base, 'Boxy');

  return existsSync(werk) ? werk : join(base, 'n8n Loop');
}

function parseSplitsSpec(
  spec: string,
): Array<{split: BeamSplit; chatId: number}> {
  const out: Array<{split: BeamSplit; chatId: number}> = [];

  for (const part of spec
    .split(',')
    .map(s => s.trim())
    .filter(Boolean)) {
    const [rawSplit, rawIds] = part.split(':');
    const split = rawSplit as BeamSplit;

    if (!(split in SPLIT_COUNTS)) {
      throw new Error(
        `Unknown BEAM split "${rawSplit}" (expected 100K, 500K, 1M, 10M)`,
      );
    }

    const max = SPLIT_COUNTS[split];

    if (!rawIds || rawIds === 'all') {
      for (let i = 1; i <= max; i++) out.push({split, chatId: i});
    } else if (rawIds.includes('-')) {
      const [a, b] = rawIds.split('-').map(Number);

      for (let i = Math.max(1, a || 1); i <= Math.min(max, b || max); i++) {
        out.push({split, chatId: i});
      }
    } else {
      const id = Number(rawIds);

      if (!Number.isInteger(id) || id < 1 || id > max) {
        throw new Error(
          `Invalid chatId "${rawIds}" for split ${split} (1..${max})`,
        );
      }

      out.push({split, chatId: id});
    }
  }

  return out;
}

async function fetchCached(url: string, destPath: string): Promise<string> {
  if (existsSync(destPath)) return readFileSync(destPath, 'utf8');
  mkdirSync(join(destPath, '..'), {recursive: true});
  const res = await fetch(url);

  if (!res.ok) {
    throw new Error(`HTTP ${res.status} fetching ${url}`);
  }

  const text = await res.text();
  writeFileSync(destPath, text, 'utf8');

  return text;
}

/**
 * Normalizes BEAM `chat.json` across both 100K/500K/1M (array of batches) and
 * 10M (array of `{plan_N: BeamBatch[]}` or batches) into a flat list of
 * session batches.
 */
function extractBatches(raw: unknown): BeamBatch[] {
  if (!Array.isArray(raw)) return [];
  const batches: BeamBatch[] = [];

  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;

    if (Array.isArray(obj.turns)) {
      batches.push(obj as unknown as BeamBatch);
    } else {
      for (const val of Object.values(obj)) {
        if (Array.isArray(val)) {
          for (const sub of val) {
            if (
              sub &&
              typeof sub === 'object' &&
              Array.isArray((sub as BeamBatch).turns)
            ) {
              batches.push(sub as BeamBatch);
            }
          }
        }
      }
    }
  }

  return batches;
}

function parseTimeAnchor(
  anchor: string | undefined,
  fallbackMs: number,
): number {
  if (!anchor) return fallbackMs;
  const normalized = anchor.replace(/-/g, ' ');
  const parsed = Date.parse(normalized);

  return Number.isFinite(parsed) ? parsed : fallbackMs;
}

function cleanBeamText(text: string): string {
  return text.replace(/\s*->->\s*\d+,\d+\s*$/, '').trim();
}

function parseJudgeJson(raw: string): {score: number; reason: string} {
  let text = raw.trim();
  const fenced = text.match(/```(?:json)?\s*(\{[\s\S]*?\})\s*```/);
  if (fenced) text = fenced[1]!.trim();
  const brace = text.match(/\{[\s\S]*\}/);
  if (brace) text = brace[0]!;

  try {
    const parsed = JSON.parse(text) as {score?: unknown; reason?: unknown};
    const score = Number(parsed.score);

    return {
      score: Number.isFinite(score) ? Math.max(0, Math.min(1, score)) : 0,
      reason: String(parsed.reason ?? ''),
    };
  } catch {
    const m = text.match(/"score"\s*:\s*([01](?:\.5|\.0)?)/);

    return {
      score: m ? Number(m[1]) : 0,
      reason: `Unparseable judge JSON: ${text.slice(0, 160)}`,
    };
  }
}

async function judgeAnswer(
  judgeModel: LanguageModel,
  rubric: string[],
  answer: string,
): Promise<{
  score: number;
  rubricScores: {item: string; score: number; reason: string}[];
}> {
  if (!rubric.length) return {score: 0, rubricScores: []};
  const rubricScores: {item: string; score: number; reason: string}[] = [];
  let sum = 0;

  for (const item of rubric) {
    const prompt = UNIFIED_LLM_JUDGE_PROMPT.replace(
      '<rubric_item>',
      item,
    ).replace('<llm_response>', answer || '(empty response)');

    const res = await generateText({
      model: judgeModel,
      prompt,
    });

    const parsed = parseJudgeJson(res.text);
    sum += parsed.score;
    rubricScores.push({item, score: parsed.score, reason: parsed.reason});
  }

  return {score: sum / rubric.length, rubricScores};
}

async function runPool<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const out: R[] = Array.from({length: items.length});
  let next = 0;

  async function worker() {
    while (true) {
      const idx = next++;
      if (idx >= items.length) return;
      out[idx] = await fn(items[idx]!, idx);
    }
  }

  await Promise.all(
    Array.from({length: Math.min(concurrency, items.length)}, () => worker()),
  );

  return out;
}

function emptyMemoryStore(): MemoryStore {
  return {
    async find() {
      return [];
    },
    async get() {
      return undefined;
    },
    async scopes() {
      return [];
    },
    async reads() {
      return {};
    },
    async noteReads() {},
    async propose() {
      throw new Error('memory writes disabled in BEAM eval');
    },
    async proposals() {
      return [];
    },
    async proposal() {
      return undefined;
    },
    async approve() {
      return null;
    },
    async reject() {},
    async apply() {
      return null;
    },
    async history() {
      return [];
    },
    async changes() {
      return [];
    },
    async revert() {
      return null;
    },
    async undo() {
      return null;
    },
    watch() {
      return () => {};
    },
  };
}

function summarizeArm(
  arm: Arm,
  results: readonly QuestionResult[],
): ArmSummary {
  const rows = results.filter(r => r.arm === arm);
  const n = rows.length || 1;
  const avgScore = rows.reduce((s, r) => s + r.score, 0) / n;
  const avgToolCalls = rows.reduce((s, r) => s + r.toolCalls, 0) / n;
  const sqlErrors = rows.reduce((s, r) => s + r.sqlErrors, 0);
  const avgInputTokens = Math.round(
    rows.reduce((s, r) => s + r.inputTokens, 0) / n,
  );

  const avgOutputTokens = Math.round(
    rows.reduce((s, r) => s + r.outputTokens, 0) / n,
  );

  const totalTokens = rows.reduce((s, r) => s + r.totalTokens, 0);
  const avgTotalTokens = Math.round(totalTokens / n);
  const avgAgentLatencyMs = Math.round(
    rows.reduce((s, r) => s + (r.agentLatencyMs ?? r.latencyMs), 0) / n,
  );

  const avgJudgeLatencyMs = Math.round(
    rows.reduce((s, r) => s + (r.judgeLatencyMs ?? 0), 0) / n,
  );

  const avgLatencyMs = Math.round(
    rows.reduce((s, r) => s + r.latencyMs, 0) / n,
  );

  const errors = rows.filter(r => r.error).length;

  const bySplit: Record<string, {questions: number; avgScore: number}> = {};

  for (const r of rows) {
    const cur = bySplit[r.split] ?? {questions: 0, avgScore: 0};
    cur.avgScore =
      (cur.avgScore * cur.questions + r.score) / (cur.questions + 1);

    cur.questions += 1;
    bySplit[r.split] = cur;
  }

  const byCategory: Record<string, {questions: number; avgScore: number}> = {};

  for (const cat of BEAM_CATEGORIES) {
    const catRows = rows.filter(r => r.category === cat);

    if (catRows.length > 0) {
      byCategory[cat] = {
        questions: catRows.length,
        avgScore: catRows.reduce((s, r) => s + r.score, 0) / catRows.length,
      };
    }
  }

  return {
    arm,
    totalQuestions: rows.length,
    avgScore,
    bySplit,
    byCategory,
    avgToolCalls,
    sqlErrors,
    avgInputTokens,
    avgOutputTokens,
    avgTotalTokens,
    totalTokens,
    avgAgentLatencyMs,
    avgJudgeLatencyMs,
    avgLatencyMs,
    errors,
  };
}

async function main() {
  const argv = process.argv.slice(2);
  const cacheDir = parseFlag(argv, '--cache-dir') ?? '/tmp/beam-cache';
  const savePath = parseFlag(argv, '--save');
  const dataDir = parseFlag(argv, '--data-dir') ?? defaultAppDataDir();
  const modelFlag = parseFlag(argv, '--model');
  const judgeModelFlag = parseFlag(argv, '--judge-model');
  const armsArg = parseFlag(argv, '--arms') ?? 'fixed,script_sql';
  const arms = armsArg
    .split(',')
    .filter((a): a is Arm => a === 'fixed' || a === 'script_sql');

  const concurrency = Math.max(
    1,
    Number(parseFlag(argv, '--concurrency') ?? '4'),
  );

  const maxPerCat = Number(parseFlag(argv, '--max-per-cat') ?? '1');
  const maxSteps = Math.max(4, Number(parseFlag(argv, '--max-steps') ?? '12'));
  const useObserver = argv.includes('--observe');
  const observerModelFlag = parseFlag(argv, '--observer-model');
  const splitsArg = argv.includes('--all')
    ? '100K:all,500K:all,1M:all,10M:all'
    : (parseFlag(argv, '--splits') ?? '100K:1,1M:1');

  const targets = parseSplitsSpec(splitsArg);

  const settings = await SettingsStore.open({
    dataDir,
    cipher: plainCipher,
  });

  const chosenModel =
    (modelFlag ? settings.model(modelFlag) : undefined) ??
    settings.model('anthropic/claude-opus-5-5') ??
    settings.model('anthropic/claude-sonnet-5-5') ??
    settings.modelFor(undefined);

  if (!chosenModel) {
    throw new Error(
      `No enabled model found in ${dataDir} (requested: ${modelFlag ?? 'default'}).`,
    );
  }

  const conn = settings.connection(chosenModel.id);

  if (!conn || !conn.keys.model) {
    throw new Error(
      `No saved API key for model ${chosenModel.id} in ${dataDir}.`,
    );
  }

  const resolved = resolveModel(conn.config, conn.keys, conn.env, {});

  // Use a fast judge by default (Sonnet 5.5 if available, else same model).
  const judgeConfig =
    (judgeModelFlag ? settings.model(judgeModelFlag) : undefined) ??
    settings.model('anthropic/claude-sonnet-5-5') ??
    chosenModel;

  const judgeConn = judgeConfig && settings.connection(judgeConfig.id);

  if (!judgeConfig || !judgeConn) {
    throw new Error(
      `No connection for judge model ${judgeModelFlag ?? chosenModel.id}`,
    );
  }

  const resolvedJudge = resolveModel(
    judgeConn.config,
    judgeConn.keys,
    judgeConn.env,
    {},
  );

  // Optional Observer model (defaults to Haiku 5.5, matching production Loop).
  const observerConfig = useObserver
    ? ((observerModelFlag ? settings.model(observerModelFlag) : undefined) ??
      settings.model('anthropic/claude-haiku-5-5') ??
      judgeConfig)
    : undefined;

  const observerConn = observerConfig
    ? settings.connection(observerConfig.id)
    : undefined;

  const resolvedObserver =
    observerConfig && observerConn
      ? resolveModel(
          observerConn.config,
          observerConn.keys,
          observerConn.env,
          {},
        )
      : undefined;

  const isolatedWorkdir = mkdtempSync(join(tmpdir(), 'beam-eval-workdir-'));
  const projectScope: MemoryScope = {kind: 'repo', remote: 'beam/eval'};

  console.log(`\n=== BEAM Benchmark Runner (Fixed vs query_memory SQL) ===`);
  console.log(`Model:            ${chosenModel.id}`);
  console.log(`Judge model:      ${judgeConfig.id}`);
  console.log(`Arms:             ${arms.join(', ')}`);
  console.log(
    `Targets:          ${targets.map(t => `${t.split}/${t.chatId}`).join(', ')}`,
  );

  console.log(
    `Concurrency:      ${concurrency}, maxSteps: ${maxSteps}, maxPerCat: ${maxPerCat || 'all'}${useObserver ? `, observe: ${observerConfig?.id}` : ''}`,
  );

  console.log(`Cache dir:        ${cacheDir}\n`);

  const allResults: QuestionResult[] = [];
  const ingestionStats: IngestionStats[] = [];
  const completedKeys = new Set<string>();

  const resultKey = (
    arm: Arm,
    split: BeamSplit,
    chatId: number,
    category: BeamCategory,
    index: number,
  ) => `${arm}:${split}:${chatId}:${category}:${index}`;

  const flushReport = () => {
    if (!savePath) return;
    const report: BeamReport = {
      timestamp: new Date().toISOString(),
      modelId: chosenModel.id,
      judgeModelId: judgeConfig.id,
      arms,
      targets,
      maxPerCat,
      ...(ingestionStats.length > 0 ? {ingestion: ingestionStats} : {}),
      summaries: arms.map(a => summarizeArm(a, allResults)),
      results: allResults,
    };

    writeFileSync(savePath, JSON.stringify(report, null, 2), 'utf8');
  };

  if (savePath && existsSync(savePath)) {
    try {
      const prev = JSON.parse(readFileSync(savePath, 'utf8')) as BeamReport;

      if (Array.isArray(prev.results) && prev.modelId === chosenModel.id) {
        for (const r of prev.results) {
          if (!r.error) {
            allResults.push(r);
            completedKeys.add(
              resultKey(r.arm, r.split, r.chatId, r.category, r.index),
            );
          }
        }

        if (allResults.length > 0) {
          console.log(
            `Resuming from ${savePath}: ${allResults.length} completed questions loaded.\n`,
          );
        }
      }
    } catch {
      // Ignore corrupt/incompatible previous file.
    }
  }

  try {
    for (const target of targets) {
      const chatCache = join(cacheDir, target.split, String(target.chatId));
      const chatUrl = `${GITHUB_RAW_BASE}/${target.split}/${target.chatId}/chat.json`;
      const pqUrl = `${GITHUB_RAW_BASE}/${target.split}/${target.chatId}/probing_questions/probing_questions.json`;

      console.log(
        `--- [${target.split}/${target.chatId}] Downloading / loading cache ---`,
      );

      const [chatRaw, pqRaw] = await Promise.all([
        fetchCached(chatUrl, join(chatCache, 'chat.json')),
        fetchCached(pqUrl, join(chatCache, 'probing_questions.json')),
      ]);

      const probingByCat = JSON.parse(pqRaw) as Record<string, BeamQuestion[]>;

      // Check whether any work remains for this chat before spinning up Postgres.
      const pendingByArm = new Map<
        Arm,
        Array<{category: BeamCategory; index: number; q: BeamQuestion}>
      >();

      let totalPendingForChat = 0;

      for (const arm of arms) {
        const items: Array<{
          category: BeamCategory;
          index: number;
          q: BeamQuestion;
        }> = [];

        for (const cat of BEAM_CATEGORIES) {
          const list = probingByCat[cat] ?? [];
          const capped = maxPerCat > 0 ? list.slice(0, maxPerCat) : list;

          for (let i = 0; i < capped.length; i++) {
            if (
              !completedKeys.has(
                resultKey(arm, target.split, target.chatId, cat, i),
              )
            ) {
              items.push({category: cat, index: i, q: capped[i]!});
            }
          }
        }

        pendingByArm.set(arm, items);
        totalPendingForChat += items.length;
      }

      if (totalPendingForChat === 0) {
        console.log(
          `  [${target.split}/${target.chatId}] Already completed in checkpoint, skipping.`,
        );

        continue;
      }

      const batches = extractBatches(JSON.parse(chatRaw));

      const pgDir = mkdtempSync(
        join(tmpdir(), `beam-pg-${target.split}-${target.chatId}-`),
      );

      const opened = await openStorage(pgDir, true);
      const pgStorage = opened.storage as PgStorage;

      try {
        const seedStart = performance.now();
        let totalMessages = 0;
        let totalChars = 0;
        const threadMetas: Array<{
          id: string;
          projectId: string;
          title: string;
          updatedAt: number;
          msgs: ModelMessage[];
        }> = [];

        const baseEpoch = Date.UTC(2024, 0, 1);

        for (let bIdx = 0; bIdx < batches.length; bIdx++) {
          const batch = batches[bIdx]!;
          const threadId = `beam-${target.split}-${target.chatId}-b${bIdx + 1}`;
          const msgs: ModelMessage[] = [];
          let firstAnchor: string | undefined;
          let lastAnchor: string | undefined;
          let firstUserSnippet = '';

          for (const turnGroup of batch.turns) {
            if (!Array.isArray(turnGroup)) continue;

            for (const m of turnGroup) {
              if (!m || typeof m.content !== 'string') continue;

              if (m.time_anchor) {
                if (!firstAnchor) firstAnchor = m.time_anchor;
                lastAnchor = m.time_anchor;
              }

              const cleaned = cleanBeamText(m.content);
              const contentWithAnchor =
                m.role === 'user' && m.time_anchor
                  ? `[Date: ${m.time_anchor}] ${cleaned}`
                  : cleaned;

              if (m.role === 'user' && !firstUserSnippet) {
                firstUserSnippet = cleaned.slice(0, 72);
              }

              const msgTime = m.time_anchor
                ? parseTimeAnchor(
                    m.time_anchor,
                    baseEpoch + (bIdx + 1) * 86_400_000,
                  )
                : undefined;

              msgs.push({
                role: m.role === 'assistant' ? 'assistant' : 'user',
                content: contentWithAnchor,
                ...(msgTime !== undefined
                  ? {providerOptions: {rokura: {at: msgTime}}}
                  : {}),
              });

              totalChars += contentWithAnchor.length;
            }
          }

          if (msgs.length === 0) continue;
          await pgStorage.threadLog.write(threadId, {
            events: [],
            history: msgs,
          });

          totalMessages += msgs.length;

          const updatedAt = parseTimeAnchor(
            lastAnchor ?? firstAnchor,
            baseEpoch + (bIdx + 1) * 86_400_000,
          );

          const anchorLabel =
            firstAnchor && lastAnchor && firstAnchor !== lastAnchor
              ? `${firstAnchor}..${lastAnchor}`
              : (firstAnchor ?? `Session ${bIdx + 1}`);

          threadMetas.push({
            id: threadId,
            projectId: 'p-beam',
            title: `Session ${bIdx + 1} (${anchorLabel}): ${firstUserSnippet}`,
            updatedAt,
            msgs,
          });
        }

        // Seed `records` with kind = 'threads' so permanent `memory_events_view` joins natively.
        await pgStorage.sql.transaction(async tx => {
          for (let i = 0; i < threadMetas.length; i++) {
            const t = threadMetas[i]!;
            await tx.query(
              `insert into records (account_id, kind, id, rev, pos, data)
               values ($1, 'threads', $2, 1, $3, $4::json)
               on conflict (account_id, kind, id) do update set data = excluded.data`,
              [
                pgStorage.accountId,
                t.id,
                i + 1,
                JSON.stringify({
                  id: t.id,
                  title: t.title,
                  projectId: t.projectId,
                  updatedAt: t.updatedAt,
                  visibility: 'private',
                }),
              ],
            );
          }
        });

        const seedMs = performance.now() - seedStart;
        const approxTokens = Math.round(totalChars / 4);
        const chatIngestion: IngestionStats = {
          split: target.split,
          chatId: target.chatId,
          sessions: threadMetas.length,
          messages: totalMessages,
          approxTokens,
          seedMs: Math.round(seedMs),
        };

        ingestionStats.push(chatIngestion);
        console.log(
          `Seeded ${threadMetas.length} sessions, ${totalMessages} messages (~${(approxTokens / 1000).toFixed(0)}k tokens) in ${Math.round(seedMs)}ms`,
        );

        // Optional: run Loop's real Observer per session (cached on disk) to populate
        // `source_type = 'session_summary'` in `org_events` and durable L0 `memories`,
        // matching how AppContext persists Observer outputs in production.
        let l0MemoryContext = '';

        if (useObserver && resolvedObserver && observerConfig) {
          const obsCachePath = join(
            chatCache,
            `observer_${observerConfig.id.replace(/[^a-z0-9_-]+/gi, '_')}.json`,
          );

          interface CachedSessionObs {
            threadId: string;
            title: string;
            updatedAt: number;
            observations: string;
            inputTokens?: number;
            outputTokens?: number;
            durable: Array<{
              scope?: string;
              topic: string;
              text: string;
            }>;
          }

          let obsList: CachedSessionObs[];

          if (existsSync(obsCachePath)) {
            obsList = JSON.parse(
              readFileSync(obsCachePath, 'utf8'),
            ) as CachedSessionObs[];

            chatIngestion.observerCached = true;
            chatIngestion.observerInputTokens = obsList.reduce(
              (s, o) => s + (o.inputTokens ?? 0),
              0,
            );

            chatIngestion.observerOutputTokens = obsList.reduce(
              (s, o) => s + (o.outputTokens ?? 0),
              0,
            );

            console.log(
              `Loaded cached Observer summaries (${obsList.length} sessions) from ${obsCachePath}`,
            );
          } else {
            const obsStart = performance.now();
            obsList = await runPool(threadMetas, 4, async t => {
              const res = await observe({
                memory: {
                  model: resolvedObserver.model,
                  config: observerConfig,
                  providerOptions: resolvedObserver.providerOptions,
                },
                messages: t.msgs,
              });

              return {
                threadId: t.id,
                title: t.title,
                updatedAt: t.updatedAt,
                observations: res.observations.trim(),
                inputTokens: res.usage.inputTokens,
                outputTokens: res.usage.outputTokens,
                durable: res.durable.map(d => ({
                  scope: d.scope,
                  topic: d.topic,
                  text: d.text,
                })),
              };
            });

            writeFileSync(
              obsCachePath,
              JSON.stringify(obsList, null, 2),
              'utf8',
            );

            const obsMs = performance.now() - obsStart;
            chatIngestion.observerCached = false;
            chatIngestion.observerMs = Math.round(obsMs);
            chatIngestion.observerInputTokens = obsList.reduce(
              (s, o) => s + (o.inputTokens ?? 0),
              0,
            );

            chatIngestion.observerOutputTokens = obsList.reduce(
              (s, o) => s + (o.outputTokens ?? 0),
              0,
            );

            console.log(
              `Observed ${obsList.length} sessions in ${(obsMs / 1000).toFixed(1)}s (${chatIngestion.observerInputTokens.toLocaleString()} in + ${chatIngestion.observerOutputTokens.toLocaleString()} out, cached to ${obsCachePath})`,
            );
          }

          const eventStore = new PgOrgEventStore(
            pgStorage.sql,
            pgStorage.accountId,
          );

          const pgMem = pgStorage.memories!(() => []) as PgMemoryStore;
          const l0Lines: string[] = [];
          const seenDurable = new Set<string>();

          for (const o of obsList) {
            if (o.observations) {
              await eventStore.upsert({
                id: `session_summary:${o.threadId}`,
                sourceType: 'session_summary',
                externalId: o.threadId,
                title: o.title,
                body: o.observations,
                visibility: 'private',
                occurredAt: o.updatedAt,
                metadata: {projectId: 'p-beam'},
              });
            }

            for (const d of o.durable) {
              const key = `${d.topic}:${d.text}`.toLowerCase();
              if (seenDurable.has(key)) continue;
              seenDurable.add(key);
              const scope: MemoryScope =
                d.scope === 'user' ? {kind: 'user'} : projectScope;

              await pgMem.apply(
                scope,
                {
                  kind: 'add',
                  fields: {
                    topic: d.topic || 'general',
                    text: d.text,
                    confidence: 'observed',
                    visibility: 'private',
                    occurredAt: o.updatedAt,
                  },
                },
                'agent',
              );

              if (l0Lines.length < 25) {
                l0Lines.push(`- [${d.topic || 'general'}] ${d.text}`);
              }
            }
          }

          if (l0Lines.length > 0) {
            l0MemoryContext = [
              'Known user preferences, standing instructions, and durable facts from past sessions (apply these whenever relevant):',
              ...l0Lines,
            ].join('\n');
          }
        }

        const fakeStore = {
          projects: [
            {id: 'p-beam', name: `beam-${target.split}-${target.chatId}`},
          ],
          threads: threadMetas,
        } as unknown as WorkspaceStore;

        const historyReader: ThreadHistoryReader = {
          loadFull: async id => {
            const loaded = await pgStorage.threadLog.read(id);

            return loaded?.history ?? null;
          },
          readTurn: (id, turn) => pgStorage.threadLog.readTurnWindow!(id, turn),
          listTurns: (id, offset, limit) =>
            pgStorage.threadLog.listTurnSummaries!(id, offset, limit),
        };

        for (const arm of arms) {
          const workItems = pendingByArm.get(arm) ?? [];
          if (workItems.length === 0) continue;

          console.log(
            `\n  >> [${target.split}/${target.chatId}] Arm: ${arm.toUpperCase()} (${workItems.length} questions)`,
          );

          const chatResults = await runPool(
            workItems,
            concurrency,
            async item => {
              const qStart = performance.now();
              let toolCalls = 0;
              let sqlCalls = 0;
              let sqlErrors = 0;
              let memorySearches = 0;
              let historyReads = 0;
              let inputTokens = 0;
              let outputTokens = 0;
              let answer = '';
              let error: string | undefined;

              try {
                const sandbox = new LocalSandbox({
                  root: isolatedWorkdir,
                  allowNetwork: 'off',
                });

                const onEvent = (ev: CoreEvent) => {
                  if (ev.type === 'tool.finished') {
                    toolCalls++;

                    if (ev.tool === 'query_memory') {
                      sqlCalls++;
                      if (!ev.ok) sqlErrors++;
                    }

                    if (ev.tool === 'memory') memorySearches++;
                    if (ev.tool === 'read_history') historyReads++;
                  }
                };

                if (arm === 'fixed') {
                  const memProvider = await memoryTools({
                    store: emptyMemoryStore(),
                    threadId: `beam-fixed-${item.category}-${item.index}`,
                    project: projectScope,
                    searchThreads: async q =>
                      searchThreads(
                        pgStorage,
                        fakeStore,
                        `beam-fixed-${item.category}-${item.index}`,
                        q,
                      ),
                  });

                  const session = new Session({
                    model: resolved.model,
                    modelId: chosenModel.id,
                    providerOptions: resolved.providerOptions,
                    modelHarness: resolved.modelHarness,
                    sandbox,
                    policy: 'yolo' as ApprovalPolicy,
                    maxSteps,
                    tools: {},
                    loadTools: async () => memProvider,
                    loadThreadHistory: historyReader,
                    ...(l0MemoryContext
                      ? {
                          sections: [
                            {
                              slot: 'memory' as const,
                              title: 'Remembered preferences & instructions',
                              body: l0MemoryContext,
                            },
                          ],
                        }
                      : {}),
                    watchWorkspace: false,
                    memory: false,
                    onEvent,
                  });

                  const prompt = [
                    'Answer the user question below using ONLY the past conversation history stored in your memory/past-threads archive.',
                    'Always search past threads first using `memory(action: "search", query: ...)` (try multiple concise keyword queries if the first misses) and inspect relevant turns with `read_history(thread_id: ..., turn: ...)`.',
                    'If the user made contradictory statements across sessions, explicitly point out both statements. If facts were updated later, use the latest value (check session numbers and dates). If there is no evidence in the past conversations, clearly state that there is no information about it.',
                    'Follow any user preferences or instructions found in the past conversations. Answer directly and concisely.',
                    '',
                    `User question: ${item.q.question}`,
                  ].join('\n');

                  const turn = await session.run(prompt);
                  answer = turn.text.trim();
                  inputTokens = turn.usage.inputTokens;
                  outputTokens = turn.usage.outputTokens;
                } else {
                  const memNs = memoryScriptNamespace(
                    {
                      sql: pgStorage.sql,
                      accountId: pgStorage.accountId,
                      visibilities: ['private', 'org'],
                    },
                    historyReader,
                  );

                  const scriptProvider = mergeProviders(
                    scriptModeProvider({namespaces: [memNs]}),
                    {
                      tools: {},
                      deferred: [memNs],
                      sections: [
                        {
                          slot: 'memory',
                          title: 'Querying org memory',
                          body: SCRIPT_MEMORY_GUIDANCE,
                        },
                      ],
                    },
                  );

                  const session = new Session({
                    model: resolved.model,
                    modelId: chosenModel.id,
                    providerOptions: resolved.providerOptions,
                    modelHarness: resolved.modelHarness,
                    sandbox,
                    policy: 'yolo' as ApprovalPolicy,
                    maxSteps,
                    tools: {},
                    loadTools: async () => scriptProvider,
                    loadThreadHistory: historyReader,
                    ...(l0MemoryContext
                      ? {
                          sections: [
                            {
                              slot: 'memory' as const,
                              title: 'Remembered preferences & instructions',
                              body: l0MemoryContext,
                            },
                          ],
                        }
                      : {}),
                    watchWorkspace: false,
                    memory: false,
                    onEvent,
                  });

                  const prompt = [
                    'Answer the user question below using ONLY the past conversation history stored in your memory/past-threads archive.',
                    'Use `run_script` with `mem.query({ sql })` and `mem.read_history({ thread_id, turn })` to run parallel lexical/SQL queries (e.g. `search_events(...)`, `memories`, `session_summary`), dedupe/sort by `occurred_at DESC, turn_num DESC`, and verify full turns in as few tool calls as possible.',
                    'If the user made contradictory statements across sessions, explicitly point out both statements. If facts were updated later, use the latest value (check session numbers and dates). If there is no evidence in the past conversations, clearly state that there is no information about it.',
                    'Follow any user preferences or instructions found in the past conversations. Answer directly and concisely.',
                    '',
                    `User question: ${item.q.question}`,
                  ].join('\n');

                  const turn = await session.run(prompt);
                  answer = turn.text.trim();
                  inputTokens = turn.usage.inputTokens;
                  outputTokens = turn.usage.outputTokens;
                }
              } catch (err) {
                error = err instanceof Error ? err.message : String(err);
              }

              const agentLatencyMs = Math.round(performance.now() - qStart);
              let judgeLatencyMs = 0;
              let score = 0;
              let rubricScores: {
                item: string;
                score: number;
                reason: string;
              }[] = [];

              if (!error) {
                const jStart = performance.now();

                try {
                  const judged = await judgeAnswer(
                    resolvedJudge.model,
                    item.q.rubric,
                    answer,
                  );

                  score = judged.score;
                  rubricScores = judged.rubricScores;
                } catch (err) {
                  error = `Judge error: ${err instanceof Error ? err.message : String(err)}`;
                }

                judgeLatencyMs = Math.round(performance.now() - jStart);
              }

              const latencyMs = Math.round(performance.now() - qStart);
              const totalTokens = inputTokens + outputTokens;
              const badge = error
                ? 'ERR'
                : score >= 0.99
                  ? '1.00'
                  : score.toFixed(2);

              console.log(
                `    [${arm}] ${target.split}/${target.chatId} ${item.category.padEnd(25)} -> ${badge} (tools:${toolCalls}${arm === 'script_sql' ? ` sqlErr:${sqlErrors}` : ''} tok:${totalTokens} agent:${(agentLatencyMs / 1000).toFixed(1)}s judge:${(judgeLatencyMs / 1000).toFixed(1)}s)${error ? ` ERR: ${error.slice(0, 80)}` : ''}`,
              );

              return {
                arm,
                split: target.split,
                chatId: target.chatId,
                category: item.category,
                index: item.index,
                question: item.q.question,
                answer,
                score,
                rubricScores,
                toolCalls,
                sqlCalls,
                sqlErrors,
                memorySearches,
                historyReads,
                inputTokens,
                outputTokens,
                totalTokens,
                agentLatencyMs,
                judgeLatencyMs,
                latencyMs,
                ...(error ? {error} : {}),
              };
            },
          );

          allResults.push(...chatResults);

          for (const r of chatResults) {
            if (!r.error) {
              completedKeys.add(
                resultKey(r.arm, r.split, r.chatId, r.category, r.index),
              );
            }
          }

          flushReport();

          const running = summarizeArm(arm, allResults);
          console.log(
            `  == Running ${arm.toUpperCase()} total: ${(running.avgScore * 100).toFixed(1)}% (${running.totalQuestions} q, sqlErr:${running.sqlErrors}, totalTok:${running.totalTokens.toLocaleString()})`,
          );
        }
      } finally {
        await pgStorage.close();
        rmSync(pgDir, {recursive: true, force: true});
      }
    }
  } finally {
    rmSync(isolatedWorkdir, {recursive: true, force: true});
  }

  const summaries = arms.map(a => summarizeArm(a, allResults));

  console.log(`\n=== BEAM A/B SUMMARY (${chosenModel.id}) ===`);

  for (const s of summaries) {
    console.log(
      `${s.arm.toUpperCase().padEnd(6)} | score: ${(s.avgScore * 100).toFixed(1)}% (${s.totalQuestions} q) | tools: ${s.avgToolCalls.toFixed(1)} | sqlErr: ${s.sqlErrors} | avgTok: ${s.avgTotalTokens.toLocaleString()} (${s.avgInputTokens.toLocaleString()} in + ${s.avgOutputTokens.toLocaleString()} out) | totalTok: ${s.totalTokens.toLocaleString()} | agentLat: ${(s.avgAgentLatencyMs / 1000).toFixed(1)}s (judge: ${(s.avgJudgeLatencyMs / 1000).toFixed(1)}s)`,
    );

    const splitLine = Object.entries(s.bySplit)
      .map(
        ([sp, v]) =>
          `${sp}: ${(v.avgScore * 100).toFixed(1)}% (${v.questions})`,
      )
      .join(' | ');

    console.log(`       | splits: ${splitLine}`);
  }

  console.log('\nBy category:');

  for (const cat of BEAM_CATEGORIES) {
    const parts = summaries.map(s => {
      const v = s.byCategory[cat];

      return v ? `${s.arm}:${(v.avgScore * 100).toFixed(0)}%` : `${s.arm}:-`;
    });

    console.log(`  ${cat.padEnd(26)} ${parts.join('  vs  ')}`);
  }

  if (savePath) {
    flushReport();
    console.log(`\nSaved BEAM report to ${savePath}`);
  }
}

await main();
