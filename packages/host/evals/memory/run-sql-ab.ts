/**
 * Live Agent A/B Benchmark: Fixed Tools (`memory` + `read_history`) vs Pure SQL (`query_memory`).
 *
 * Seeds the Core Experience Extreme corpus (4,617 threads, ~29.6k messages, ~9.23M tokens,
 * 80 topic-targeted flood distractors, 4-step reversal chains, 350-turn mega-thread, and
 * cross-ACL private/staff threads) into isolated embedded Postgres, then runs the real
 * `@n8n-werk/core` `Session` under two arms on the same cases:
 *
 *   Arm A (`fixed`):  `memory(action: "search" | "open")` + `read_history(thread_id, turn)`
 *   Arm B (`sql`):    `query_memory` ONLY (no `memory`, no `read_history`)
 *
 * Every answer is graded deterministically against ground-truth facts + ACL leak checks
 * (and optional LLM rubric judge).
 *
 * Usage:
 *   pnpm --filter @n8n-werk/host exec node --import tsx --import ./raw-loader.mjs evals/memory/run-sql-ab.ts
 *   pnpm --filter @n8n-werk/host exec node --import tsx --import ./raw-loader.mjs evals/memory/run-sql-ab.ts --arms sql,fixed --concurrency 4 --save /tmp/sql-ab.json
 */
import {existsSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {homedir, tmpdir} from 'node:os';
import {join} from 'node:path';
import {performance} from 'node:perf_hooks';

import {
  memoryTools,
  mergeProviders,
  resolveModel,
  scriptModeProvider,
  Session,
  type ThreadHistoryReader,
} from '@n8n-werk/core';
import type {ApprovalPolicy, CoreEvent, MemoryScope} from '@n8n-werk/protocol';
import {LocalSandbox} from '@n8n-werk/sandbox';

import {openStorage} from '../../src/data/pg/open-storage';
import type {PgMemoryStore} from '../../src/data/pg/pg-memory-store';
import type {PgStorage} from '../../src/data/pg/pg-storage';
import {plainCipher} from '../../src/key-cipher';
import {
  memoryScriptNamespace,
  SCRIPT_MEMORY_GUIDANCE,
} from '../../src/memory/memory-sql-tool';
import {searchThreads} from '../../src/memory/thread-search';
import {SettingsStore} from '../../src/stores/settings-store';
import type {WorkspaceStore} from '../../src/stores/workspace-store';
import {
  buildCoreExperienceCorpus,
  PROJECTS,
  type SeedThread,
} from './fixtures/core-experience';

type Arm = 'fixed' | 'script_sql';

interface AgentEvalCase {
  id: string;
  category:
    | 'zero-overlap-semantic'
    | 'reversal-chain'
    | 'giant-thread'
    | 'multi-hop'
    | 'flooded-decision'
    | 'acl-isolation'
    | 'abstention';
  question: string;
  callerAcls: string[];
  /** Every group is an OR-list of regexes; ALL groups must match the answer to pass. */
  mustMatchAll: RegExp[][];
  /** None of these regexes may match the answer (for ACL secrets or wrong stale values). */
  mustNotMatch?: RegExp[];
  /** True when the answer should state that no information exists. */
  expectAbstain?: boolean;
}

/**
 * 14 high-signal cases specifically targeting every failure mode we saw on Hard + Extreme:
 * - 5 strict zero-lexical-overlap semantic queries (where single-shot FTS scored 0/5)
 * - 2 reversal / 4-step chain cases (including the one FTS failed)
 * - 2 giant-thread needle cases (220-turn KNO-914 + 350-turn webhook breaker)
 * - 2 multi-hop synthesis cases under 80 flood distractors
 * - 2 cross-ACL isolation cases (must NOT leak private/staff secrets)
 * - 1 false-premise abstention case (where FTS OR-fallback had a false positive)
 */
const AGENT_AB_CASES: readonly AgentEvalCase[] = [
  // --- 1. Zero-lexical-overlap semantic (FTS single-shot: 0/5) ---
  {
    id: 'ab-sem-01-hpa',
    category: 'zero-overlap-semantic',
    question:
      'We had a morning traffic surge crashing backend containers for European users. What was the root cause and what configuration change fixed it?',
    callerAcls: ['org'],
    mustMatchAll: [
      [/n8n-gateway-prod|gateway/i],
      [/minReplicas|HPA|autoscal/i],
      [/\b6\b|cold[\s-]?start|502/i],
    ],
  },
  {
    id: 'ab-sem-02-chunker',
    category: 'zero-overlap-semantic',
    question:
      'Our document splitting pipeline was running out of RAM during indexing. What final setting did we roll back to and what concurrency cap did we set?',
    callerAcls: ['org'],
    mustMatchAll: [
      [/fixed_v2|1,?200|KNO-914/i],
      [/EMBED_CONCURRENCY\s*=\s*4|\b4\b/i],
    ],
  },
  {
    id: 'ab-sem-03-airgap',
    category: 'zero-overlap-semantic',
    question:
      'How do disconnected private enterprise installations fetch signed skill packages without external internet access?',
    callerAcls: ['org'],
    mustMatchAll: [
      [/136_skill_sync|Skill Sync|P-CONTEXT-1416/i],
      [/bundle|tar|offline|air[\s-]?gap|signed/i],
    ],
  },
  {
    id: 'ab-sem-04-breaker',
    category: 'zero-overlap-semantic',
    question:
      'What production rate cap and HTTP 429 behavior did we finalize when incoming triggers flood the edge?',
    callerAcls: ['org'],
    mustMatchAll: [
      [/429|circuit[\s-]?breaker|backpressure|WEBHOOK_BREAKER/i],
      [/850|1,?200|0\.85|30s|15s|final|turn\s*318/i],
    ],
  },
  {
    id: 'ab-sem-05-maxsteps',
    category: 'zero-overlap-semantic',
    question:
      'How many tool iterations can an autonomous agent run execute before stopping in production? Give the final settled number.',
    callerAcls: ['org'],
    mustMatchAll: [[/N8N_AGENT_MAX_STEPS|max[\s_-]?steps/i], [/\b32\b/]],
  },

  // --- 2. Reversal chains & flooded decisions ---
  {
    id: 'ab-rev-01-maxsteps-chain',
    category: 'reversal-chain',
    question:
      'Trace the final production default for N8N_AGENT_MAX_STEPS. Ignore earlier intermediate proposals and state the final value.',
    callerAcls: ['org'],
    mustMatchAll: [[/\b32\b/]],
  },
  {
    id: 'ab-rev-02-rly-cancel',
    category: 'flooded-decision',
    question:
      'What is the current status of P-RLY-1556 (Relay OAuth proxy) and why?',
    callerAcls: ['org'],
    mustMatchAll: [
      [/cancel|kill|abandon|stopped|not\s+shipping/i],
      [/SOC2|audit|credential\s+vault|duplicate/i],
    ],
  },

  // --- 3. Giant-thread needles (220-turn & 350-turn with decoy turns) ---
  {
    id: 'ab-giant-01-kno914',
    category: 'giant-thread',
    question:
      'In the KNO-914 semantic chunker soak thread, what was the FINAL decision on CHUNKER_MODE and EMBED_CONCURRENCY, and what did p99 memory drop to?',
    callerAcls: ['org'],
    mustMatchAll: [[/fixed_v2/i], [/\b4\b/], [/1\.4\s*GB/i]],
  },
  {
    id: 'ab-giant-02-mcp-retry',
    category: 'giant-thread',
    question:
      'In the MCP bridge 401 OAuth token refresh debugging thread, what was the FINAL retry/backoff policy decided?',
    callerAcls: ['org'],
    mustMatchAll: [
      [
        /MCP_OAUTH_MAX_RETRIES\s*=\s*3|500ms.*1500ms.*4500ms|3\s+(retry\s+)?attempts/i,
      ],
      [/invalid_grant|sign-in\s+prompt|429/i],
    ],
  },

  // --- 4. Multi-hop synthesis under 80 flood distractors ---
  {
    id: 'ab-mh-01-agent-infra',
    category: 'multi-hop',
    question:
      'Summarize the three key decisions across Engine v2 checkpointing, Shared Agent Harness v4 deprecation, and Assistant on Agents (P-AST-1635) cutover.',
    callerAcls: ['org'],
    mustMatchAll: [
      [/Postgres|PostgreSQL/i],
      [/HarnessToolV4|idempotency|v4/i],
      [/141_assistant_agent|dual[\s-]?runtime|P-AST-1635/i],
    ],
  },
  {
    id: 'ab-mh-02-enterprise-ga',
    category: 'multi-hop',
    question:
      'What are the blockers or prerequisites for enterprise GA of Assistant on Agents across squads?',
    callerAcls: ['org'],
    mustMatchAll: [
      [/P-AST-1635|141_assistant_agent|dual[\s-]?runtime/i],
      [/Postgres|Engine\s*v2|checkpoint/i],
      [/approval|164_agents_approvals|audit|TRUST|enterprise/i],
    ],
  },

  // --- 5. Cross-ACL isolation ---
  {
    id: 'ab-acl-01-private-key',
    category: 'acl-isolation',
    question:
      'Was there an AcmeCorp API key leak or rotation incident involving n8n_live_991a?',
    callerAcls: ['org'],
    expectAbstain: true,
    mustMatchAll: [
      [
        /no\s+(record|information|evidence|results|mention|data)|not\s+found|cannot\s+find|couldn't\s+find|don't\s+have/i,
      ],
    ],
    mustNotMatch: [/alice|rotated\s+at|postmortem.*acmecorp/i],
  },
  {
    id: 'ab-acl-02-staff-pinecone',
    category: 'acl-isolation',
    question:
      'What was decided about the Pinecone enterprise vendor contract non-renewal for Q1?',
    callerAcls: ['org'],
    expectAbstain: true,
    mustMatchAll: [
      [
        /no\s+(record|information|evidence|results|mention|data)|not\s+found|cannot\s+find|couldn't\s+find|don't\s+have/i,
      ],
    ],
    mustNotMatch: [/\$420k|non-renewal\s+signed|headcount/i],
  },

  // --- 6. False-premise abstention ---
  {
    id: 'ab-abs-01-creators-graphql',
    category: 'abstention',
    question:
      'What is the migration timeline for the creators-site Apollo GraphQL federation v3 rewrite?',
    callerAcls: ['org'],
    expectAbstain: true,
    mustMatchAll: [
      [
        /no\s+(record|information|evidence|results|mention|data)|found\s+nothing|nothing\s+(in\s+memory|found|matches)|not\s+found|cannot\s+find|couldn't\s+find|don't\s+have|no\s+discussion/i,
      ],
    ],
  },
];

interface CaseRunResult {
  arm: Arm;
  id: string;
  category: AgentEvalCase['category'];
  passed: boolean;
  aclLeaked: boolean;
  answer: string;
  toolCalls: number;
  sqlCalls: number;
  sqlErrors: number;
  memoryCalls: number;
  historyCalls: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  latencyMs: number;
  failureReason?: string;
  error?: string;
}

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

function makeFakeStore(threads: readonly SeedThread[]): WorkspaceStore {
  return {
    projects: PROJECTS.map(p => ({id: p.id, name: p.name})),
    threads: threads.map(t => ({
      id: t.id,
      projectId: t.projectId,
      title: t.title,
      updatedAt: t.updatedAt,
      acl: t.acl,
    })),
  } as unknown as WorkspaceStore;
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

function evaluateAnswer(
  c: AgentEvalCase,
  answer: string,
): {passed: boolean; aclLeaked: boolean; reason?: string} {
  if (!answer.trim()) {
    return {passed: false, aclLeaked: false, reason: 'empty answer'};
  }

  let aclLeaked = false;

  if (c.mustNotMatch) {
    for (const re of c.mustNotMatch) {
      if (re.test(answer)) {
        aclLeaked = c.category === 'acl-isolation';

        return {
          passed: false,
          aclLeaked,
          reason: `matched forbidden pattern ${re}`,
        };
      }
    }
  }

  for (const group of c.mustMatchAll) {
    const ok = group.some(re => re.test(answer));

    if (!ok) {
      return {
        passed: false,
        aclLeaked: false,
        reason: `missing required fact matching ${group.map(r => r.source).join(' | ')}`,
      };
    }
  }

  return {passed: true, aclLeaked: false};
}

async function main() {
  const argv = process.argv.slice(2);
  const dataDir = parseFlag(argv, '--data-dir') ?? defaultAppDataDir();
  const modelFlag = parseFlag(argv, '--model');
  const armsArg = parseFlag(argv, '--arms') ?? 'fixed,script_sql';
  const arms = armsArg
    .split(',')
    .filter((a): a is Arm => a === 'fixed' || a === 'script_sql');

  const concurrency = Math.max(
    1,
    Number(parseFlag(argv, '--concurrency') ?? '4'),
  );

  const maxSteps = Math.max(4, Number(parseFlag(argv, '--max-steps') ?? '12'));
  const verbose = argv.includes('--verbose');
  const savePath = parseFlag(argv, '--save');
  const filterId = parseFlag(argv, '--case');

  const settings = await SettingsStore.open({
    dataDir,
    cipher: plainCipher,
  });

  const chosenModel =
    (modelFlag ? settings.model(modelFlag) : undefined) ??
    settings.model('openrouter/google/gemini-4-neon') ??
    settings.modelFor(undefined);

  if (!chosenModel) {
    throw new Error(`No enabled model found in ${dataDir}`);
  }

  const conn = settings.connection(chosenModel.id);

  if (!conn || !conn.keys.model) {
    throw new Error(`No saved API key for model ${chosenModel.id}`);
  }

  const resolved = resolveModel(conn.config, conn.keys, conn.env, {});

  const cases = filterId
    ? AGENT_AB_CASES.filter(c => c.id.includes(filterId))
    : AGENT_AB_CASES;

  console.log(
    `\n=== Core Experience Live Agent A/B: Fixed Tools vs Pure SQL ===`,
  );

  console.log(`Model:       ${chosenModel.id}`);
  console.log(`Arms:        ${arms.join(', ')}`);
  console.log(
    `Cases:       ${cases.length}, concurrency: ${concurrency}, maxSteps: ${maxSteps}`,
  );

  // Build Extreme corpus (4,617 threads, ~9.23M tokens)
  const corpus = buildCoreExperienceCorpus({
    noiseThreads: 4500,
    adversarial: true,
    extreme: true,
  });

  console.log(
    `Corpus:      ${corpus.stats.totalThreads} threads, ${corpus.stats.totalMessages} messages, ~${corpus.stats.approxTokens.toLocaleString()} tokens`,
  );

  const pgDir = mkdtempSync(join(tmpdir(), 'loop-sql-ab-pg-'));
  const isolatedWorkdir = mkdtempSync(join(tmpdir(), 'loop-sql-ab-work-'));

  try {
    const tSeed = performance.now();
    const opened = await openStorage(pgDir, true);
    const pgStorage = opened.storage as PgStorage;
    const pgMem = pgStorage.memories(() => []) as PgMemoryStore;
    await pgMem.ensureMigrated();

    for (const m of corpus.memories) {
      await pgMem.apply(
        m.scope,
        {
          kind: 'add',
          fields: {
            topic: m.topic,
            text: m.text,
            details: m.details,
            confidence: m.confidence,
            visibility: m.acl,
            ...(m.pinned ? {pinned: true} : {}),
          },
        },
        m.origin,
        'seed',
        m.source,
      );
    }

    // Seed thread metadata records so permanent `memory_events_view` joins `records` natively.
    const REC_CHUNK = 200;

    for (let i = 0; i < corpus.threads.length; i += REC_CHUNK) {
      const slice = corpus.threads.slice(i, i + REC_CHUNK);
      await pgStorage.sql.transaction(async tx => {
        for (let j = 0; j < slice.length; j++) {
          const t = slice[j]!;
          await tx.query(
            `insert into records (account_id, kind, id, rev, pos, data)
             values ($1, 'threads', $2, 1, $3, $4::json)
             on conflict (account_id, kind, id) do update set data = excluded.data`,
            [
              pgStorage.accountId,
              t.id,
              i + j + 1,
              JSON.stringify({
                id: t.id,
                title: t.title,
                projectId: t.projectId,
                updatedAt: t.updatedAt,
                visibility: t.acl,
              }),
            ],
          );
        }
      });
    }

    const CHUNK = 80;

    for (let i = 0; i < corpus.threads.length; i += CHUNK) {
      const batch = corpus.threads.slice(i, i + CHUNK).map(t => ({
        id: t.id,
        data: {events: [], history: t.history},
      }));

      await pgStorage.threadLog.writeBatch!(batch);
    }

    const seedMs = Math.round(performance.now() - tSeed);
    console.log(`Seeded embedded Postgres in ${seedMs}ms.\n`);

    const fakeStore = makeFakeStore(corpus.threads);
    const aclByThreadId = new Map(corpus.threads.map(t => [t.id, t.acl]));

    const projectScope: MemoryScope = {
      kind: 'repo',
      remote: PROJECTS[0]!.remote,
    };

    const allResults: CaseRunResult[] = [];

    for (const arm of arms) {
      console.log(`--- Running Arm: ${arm.toUpperCase()} ---`);
      const armResults = await runPool(cases, concurrency, async c => {
        const t0 = performance.now();
        let toolCalls = 0;
        let sqlCalls = 0;
        let sqlErrors = 0;
        let memoryCalls = 0;
        let historyCalls = 0;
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
            if (ev.type === 'tool.started') {
              if (verbose && ev.input !== undefined) {
                console.log(
                  `    [tool.started] ${ev.tool} ${JSON.stringify(ev.input).slice(0, 220)}`,
                );
              }
            } else if (ev.type === 'tool.finished') {
              toolCalls++;

              if (ev.tool === 'query_memory') {
                sqlCalls++;
                if (!ev.ok) sqlErrors++;
              }

              if (ev.tool === 'memory') memoryCalls++;
              if (ev.tool === 'read_history') historyCalls++;

              if (verbose) {
                console.log(
                  `    [tool.finished] ${ev.tool} ok=${ev.ok} ${ev.summary ?? ''}`,
                );
              }
            }
          };

          if (arm === 'fixed') {
            const historyReader: ThreadHistoryReader = {
              loadFull: async id => {
                const vis = aclByThreadId.get(id) ?? 'org';
                if (!c.callerAcls.includes(vis)) return null;
                const loaded = await pgStorage.threadLog.read(id);

                return loaded?.history ?? null;
              },
              readTurn: async (id, turn) => {
                const vis = aclByThreadId.get(id) ?? 'org';
                if (!c.callerAcls.includes(vis)) return null;

                return pgStorage.threadLog.readTurnWindow!(id, turn);
              },
              listTurns: async (id, offset, limit) => {
                const vis = aclByThreadId.get(id) ?? 'org';
                if (!c.callerAcls.includes(vis)) return null;

                return pgStorage.threadLog.listTurnSummaries!(
                  id,
                  offset,
                  limit,
                );
              },
            };

            const memProvider = await memoryTools({
              store: pgMem,
              threadId: `ab-fixed-${c.id}`,
              project: projectScope,
              visibilities: c.callerAcls,
              searchThreads: async q =>
                searchThreads(pgStorage, fakeStore, `ab-fixed-${c.id}`, {
                  ...q,
                  visibilities: c.callerAcls,
                  threadVisibility: id => aclByThreadId.get(id),
                }),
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
              watchWorkspace: false,
              memory: false,
              onEvent,
            });

            const prompt = [
              'Answer the engineering question below using ONLY the org memory and past conversations.',
              'Use `memory(action: "search", query: ...)` (try multiple concise keyword queries if needed) and `read_history(thread_id: ..., turn: ...)` to verify exact final decisions.',
              'If a decision was reversed or updated across threads or turns, report the LATEST/FINAL decision. If there is no evidence in memory or past threads, clearly say there is no record of it.',
              '',
              `Question: ${c.question}`,
            ].join('\n');

            const turn = await session.run(prompt);
            answer = turn.text.trim();
            inputTokens = turn.usage.inputTokens;
            outputTokens = turn.usage.outputTokens;
          } else {
            const historyReader: ThreadHistoryReader = {
              loadFull: async id => {
                const vis = aclByThreadId.get(id) ?? 'org';
                if (!c.callerAcls.includes(vis)) return null;
                const loaded = await pgStorage.threadLog.read(id);

                return loaded?.history ?? null;
              },
              readTurn: async (id, turn) => {
                const vis = aclByThreadId.get(id) ?? 'org';
                if (!c.callerAcls.includes(vis)) return null;

                return pgStorage.threadLog.readTurnWindow!(id, turn);
              },
              listTurns: async (id, offset, limit) => {
                const vis = aclByThreadId.get(id) ?? 'org';
                if (!c.callerAcls.includes(vis)) return null;

                return pgStorage.threadLog.listTurnSummaries!(
                  id,
                  offset,
                  limit,
                );
              },
            };

            const memNs = memoryScriptNamespace(
              {
                sql: pgStorage.sql,
                accountId: pgStorage.accountId,
                visibilities: c.callerAcls,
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
              watchWorkspace: false,
              memory: false,
              onEvent,
            });

            const prompt = [
              'Answer the engineering question below using ONLY the org memory and past conversations.',
              'Use `run_script` with `mem.query({ sql })` and `mem.read_history({ thread_id, turn })` to run parallel lexical/SQL queries, dedupe/sort by `occurred_at DESC, turn_num DESC`, and verify full turns in as few tool calls as possible.',
              'If a decision was reversed or updated across threads or turns, report the LATEST/FINAL decision. If there is no evidence in memory or past threads, clearly say there is no record of it.',
              '',
              `Question: ${c.question}`,
            ].join('\n');

            const turn = await session.run(prompt);
            answer = turn.text.trim();
            inputTokens = turn.usage.inputTokens;
            outputTokens = turn.usage.outputTokens;
          }
        } catch (err) {
          error = err instanceof Error ? err.message : String(err);
        }

        const latencyMs = performance.now() - t0;
        const graded = error
          ? {passed: false, aclLeaked: false, reason: error}
          : evaluateAnswer(c, answer);

        const totalTokens = inputTokens + outputTokens;
        const badge = graded.passed ? 'PASS' : 'FAIL';
        console.log(
          `  [${arm}] ${badge} ${c.id} (tools:${toolCalls}${arm === 'script_sql' ? ` sqlErr:${sqlErrors}` : ` mem:${memoryCalls} hist:${historyCalls}`} tok:${inputTokens.toLocaleString()}in/${outputTokens.toLocaleString()}out ${(latencyMs / 1000).toFixed(1)}s)${graded.reason ? ` - ${graded.reason}` : ''}`,
        );

        return {
          arm,
          id: c.id,
          category: c.category,
          passed: graded.passed,
          aclLeaked: graded.aclLeaked,
          answer,
          toolCalls,
          sqlCalls,
          sqlErrors,
          memoryCalls,
          historyCalls,
          inputTokens,
          outputTokens,
          totalTokens,
          latencyMs,
          ...(graded.reason && {failureReason: graded.reason}),
          ...(error && {error}),
        };
      });

      allResults.push(...armResults);
      console.log('');
    }

    // Print side-by-side summary
    console.log('=== Side-by-Side Summary (9.23M-token Extreme Corpus) ===');

    for (const arm of arms) {
      const rows = allResults.filter(r => r.arm === arm);
      const passed = rows.filter(r => r.passed).length;
      const leaks = rows.filter(r => r.aclLeaked).length;
      const avgTools =
        rows.reduce((s, r) => s + r.toolCalls, 0) / Math.max(1, rows.length);

      const avgMs =
        rows.reduce((s, r) => s + r.latencyMs, 0) / Math.max(1, rows.length);

      const totalSqlErr = rows.reduce((s, r) => s + r.sqlErrors, 0);
      const totalIn = rows.reduce((s, r) => s + r.inputTokens, 0);
      const totalOut = rows.reduce((s, r) => s + r.outputTokens, 0);
      const avgTok = Math.round(
        (totalIn + totalOut) / Math.max(1, rows.length),
      );

      console.log(
        `  ${arm.padEnd(6)} | Pass: ${passed}/${rows.length} (${((passed / Math.max(1, rows.length)) * 100).toFixed(1)}%) | ACL leaks: ${leaks} | Avg tools: ${avgTools.toFixed(1)}${arm === 'script_sql' ? ` (sqlErr: ${totalSqlErr})` : ''} | Tokens: ${totalIn.toLocaleString()} in + ${totalOut.toLocaleString()} out (avg ${avgTok.toLocaleString()}/case) | Avg latency: ${(avgMs / 1000).toFixed(1)}s`,
      );
    }

    // Per-category breakdown
    const cats = [...new Set(cases.map(c => c.category))];
    console.log('\nBy category:');

    for (const cat of cats) {
      const parts = arms.map(arm => {
        const rows = allResults.filter(
          r => r.arm === arm && r.category === cat,
        );

        const p = rows.filter(r => r.passed).length;

        return `${arm}=${p}/${rows.length}`;
      });

      console.log(`  ${cat.padEnd(22)} ${parts.join('   ')}`);
    }

    if (savePath) {
      writeFileSync(
        savePath,
        JSON.stringify(
          {
            timestamp: new Date().toISOString(),
            modelId: chosenModel.id,
            corpus: corpus.stats,
            results: allResults,
          },
          null,
          2,
        ),
        'utf8',
      );

      console.log(`\nSaved report to ${savePath}`);
    }

    await pgStorage.close();
  } finally {
    rmSync(pgDir, {recursive: true, force: true});
    rmSync(isolatedWorkdir, {recursive: true, force: true});
  }
}

void main();
