import assert from 'node:assert/strict';
import {createServer, type Server} from 'node:http';
import {afterEach, describe, it} from 'node:test';
import {gzip, gzipSync} from 'node:zlib';

import {CoreEvent} from '@n8n-werk/protocol';
import {decodeWire, encodeWire} from '@n8n-werk/protocol/host-api/wire';

import {openLocalPostgres} from '../src/data/pg/local-pg.ts';
import {migrate} from '../src/data/pg/migrations.ts';
import {pgStorage} from '../src/data/pg/pg-storage.ts';
import type {Sql} from '../src/data/pg/sql.ts';
import {
  createRemoteStorage,
  dispatchStorageRpc,
  JSON_ONLY_STORAGE_RPC_OPS,
  STORAGE_RPC_PATH,
} from '../src/data/remote-storage.ts';
import {
  extractToolCallDetail,
  MAX_TAIL_BYTES,
  projectEventsForView,
} from '../src/stores/workspace/event-compaction.ts';
import {
  EARLIER_EVENT_PAGE,
  earlierEventsPage,
  INITIAL_EVENT_TAIL,
} from '../src/views/workspace.ts';
import {sharePostgresForFile} from './shared-postgres.ts';

sharePostgresForFile();

const openDbs: Sql[] = [];
const openServers: Server[] = [];

afterEach(async () => {
  while (openServers.length > 0) {
    const s = openServers.pop()!;
    await new Promise<void>(resolve => s.close(() => resolve()));
  }

  while (openDbs.length > 0) {
    await openDbs.pop()!.close();
  }
});

/** Mirrors apps/server/src/account-gate.ts + respond.ts (JSON_ONLY fast path + async gzip >= 32 KiB). */
async function startStorageHttpServer(
  storage: ReturnType<typeof pgStorage>,
): Promise<{
  url: string;
  stats: {asyncGzipCount: number; syncGzipCount: number};
}> {
  const stats = {asyncGzipCount: 0, syncGzipCount: 0};

  const server = createServer((req, res) => {
    if (req.method !== 'POST' || req.url !== STORAGE_RPC_PATH) {
      res.writeHead(404);
      res.end();

      return;
    }

    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', async () => {
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          op: string;
          args?: unknown[];
        };

        const args = Array.isArray(body.args)
          ? body.args.map(a => decodeWire(a))
          : [];

        const value = await dispatchStorageRpc(storage, body.op, args);
        const wireValue = JSON_ONLY_STORAGE_RPC_OPS.has(body.op)
          ? (value ?? null)
          : encodeWire(value ?? null);

        const raw = Buffer.from(JSON.stringify({ok: true, value: wireValue}));
        const acceptsGzip = /\bgzip\b/i.test(
          String(req.headers['accept-encoding'] ?? ''),
        );

        const headers: Record<string, string> = {
          'content-type': 'application/json',
        };

        if (acceptsGzip && raw.length >= 32 * 1024) {
          stats.asyncGzipCount++;
          headers['content-encoding'] = 'gzip';
          gzip(raw, {level: 1}, (err, payload) => {
            if (res.destroyed || res.writableEnded || res.headersSent) return;

            if (err) {
              delete headers['content-encoding'];
              res.writeHead(200, headers);
              res.end(raw);

              return;
            }

            res.writeHead(200, headers);
            res.end(payload);
          });

          return;
        }

        const useSyncGzip = acceptsGzip && raw.length >= 1024;

        if (useSyncGzip) {
          stats.syncGzipCount++;
          headers['content-encoding'] = 'gzip';
        }

        const payload = useSyncGzip ? gzipSync(raw, {level: 1}) : raw;
        res.writeHead(200, headers);
        res.end(payload);
      } catch (err) {
        res.writeHead(500, {'content-type': 'application/json'});
        res.end(JSON.stringify({ok: false, error: String(err)}));
      }
    });
  });

  openServers.push(server);

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');

  return {url: `http://127.0.0.1:${addr.port}`, stats};
}

/** Builds a rich multi-turn thread exercising every major CoreEvent type (tools, subagents, approvals, attachments, steering, errors). */
function buildRichThreadEvents(
  sessionId: string,
  turnCount: number,
): CoreEvent[] {
  const events: CoreEvent[] = [];
  let seq = 0;
  let at = 1_760_000_000_000;

  const push = (ev: CoreEvent) => {
    events.push(CoreEvent.parse(ev));
  };

  for (let t = 0; t < turnCount; t++) {
    const isRich = t % 5 === 0;
    const isSteered = t % 7 === 1;
    const isSubagent = t % 6 === 2;
    const isApproval = t % 8 === 3;
    const isErrorTurn = t % 11 === 4;

    push({
      sessionId,
      seq: seq++,
      type: 'turn.started',
      at: (at += 1000),
      text: `Turn ${t}: inspect & update module ${t} — unicode 🚀 café`,
      ...(isRich && {
        attachments: [
          {
            id: `att-${t}`,
            name: `screenshot-${t}.png`,
            mediaType: 'image/png',
            size: 42_000,
          },
        ],
      }),
    });

    if (isRich) {
      push({
        sessionId,
        seq: seq++,
        type: 'memory.recalled',
        moment: 'turn',
        entries: [
          {
            id: `mem-${t}`,
            where: 'project / perf',
            text: `Remembered fact for turn ${t}`,
          },
        ],
      });
    }

    // Multiple tool calls per turn (including large outputs to trigger async gzip >= 32 KiB).
    const toolCalls = isRich ? 8 : 5;

    for (let c = 0; c < toolCalls; c++) {
      const callId = `call-${t}-${c}`;
      const isBigTool = isRich && c === 0;
      const isFailedTool = c === toolCalls - 1 && isErrorTurn;

      push({
        sessionId,
        seq: seq++,
        type: 'tool.started',
        callId,
        tool: c % 2 === 0 ? 'run_script' : 'mcp:linear/list_issues',
        at: (at += 50),
        input: {
          title: `Step ${c} of turn ${t}`,
          args: {nested: [1, true, null, `val-${t}-${c}`]},
        },
      });

      if (c === 1 && isRich) {
        push({
          sessionId,
          seq: seq++,
          type: 'job.updated',
          callId,
          jobId: `job-${t}`,
          command: 'pnpm test',
          startedAt: at,
          state: 'running',
        });

        push({
          sessionId,
          seq: seq++,
          type: 'job.updated',
          callId,
          jobId: `job-${t}`,
          command: 'pnpm test',
          startedAt: at,
          endedAt: (at += 200),
          state: 'exited',
          exitCode: 0,
          output: 'All 42 tests passed\n',
        });
      }

      push({
        sessionId,
        seq: seq++,
        type: 'tool.finished',
        callId,
        ok: !isFailedTool,
        summary: isFailedTool
          ? 'Command exited with status 1'
          : `Completed step ${c}`,
        ...(c % 2 === 0 && {exitCode: isFailedTool ? 1 : 0}),
        output: isBigTool
          ? `Big tool output for turn ${t}: ` + 'x'.repeat(24 * 1024)
          : `Result for turn ${t} step ${c}`,
        ...(c === 0 && {
          fileEdits: [
            {
              kind: 'edit' as const,
              path: `src/mod-${t}.ts`,
              oldString: 'const x = 1;',
              newString: 'const x = 2;',
            },
          ],
        }),
      });
    }

    if (isApproval) {
      const reqId = `req-${t}`;
      push({
        sessionId,
        seq: seq++,
        type: 'approval.request',
        requestId: reqId,
        callId: `call-${t}-0`,
        action: {
          kind: 'exec',
          command: 'git status',
          summary: 'Check git status',
        },
      });

      push({
        sessionId,
        seq: seq++,
        type: 'approval.resolved',
        requestId: reqId,
        approved: true,
      });

      push({
        sessionId,
        seq: seq++,
        type: 'approval.granted',
        callId: `call-${t}-1`,
        action: {
          kind: 'mcp',
          server: 'linear',
          tool: 'list_issues',
          input: {limit: 5},
        },
      });
    }

    if (isSubagent) {
      const agentId = `agent-${t}`;
      const callId = `spawn-${t}`;
      push({
        sessionId,
        seq: seq++,
        type: 'agent.started',
        callId,
        agentId,
        agent: 'general',
        description: `Explore module ${t}`,
        task: `Inspect files for turn ${t}`,
      });

      push({
        sessionId,
        seq: seq++,
        type: 'agent.tool',
        callId,
        agentId,
        toolCallId: `subcall-${t}`,
        tool: 'search',
        status: 'running',
        subject: 'foo',
      });

      push({
        sessionId,
        seq: seq++,
        type: 'agent.tool',
        callId,
        agentId,
        toolCallId: `subcall-${t}`,
        tool: 'search',
        status: 'ok',
        summary: '3 matches',
      });

      push({
        sessionId,
        seq: seq++,
        type: 'agent.step',
        callId,
        agentId,
        step: {
          inputTokens: 1200,
          outputTokens: 300,
          cacheReadTokens: 800,
          cacheWriteTokens: 100,
        },
      });

      push({
        sessionId,
        seq: seq++,
        type: 'agent.finished',
        callId,
        agentId,
        status: 'completed',
        usage: {inputTokens: 1200, outputTokens: 300},
        durationMs: 450,
      });
    }

    if (isSteered) {
      push({
        sessionId,
        seq: seq++,
        type: 'turn.steered',
        at: (at += 100),
        text: `Steer turn ${t}: also check edge cases`,
      });

      push({
        sessionId,
        seq: seq++,
        type: 'turn.replied',
        at: (at += 100),
        text: 'Checking edge cases too.',
      });
    }

    if (isRich) {
      push({
        sessionId,
        seq: seq++,
        type: 'mcp.update',
        key: `linear:issue-${t}`,
        message: `Issue LIN-${t} moved to In Progress`,
      });

      push({
        sessionId,
        seq: seq++,
        type: 'memory.updated',
        phase: 'observed',
        tokensBefore: 50_000,
        tokensAfter: 12_000,
        messages: 30,
      });
    }

    push({
      sessionId,
      seq: seq++,
      type: 'context.updated',
      contextTokens: 15_000 + t * 500,
      breakdown: {
        system: 2000,
        tools: 3000,
        rules: 1000,
        conversation: 9000 + t * 500,
      },
    });

    push({
      sessionId,
      seq: seq++,
      type: 'assistant.delta',
      text: `Finished turn ${t} with all checks passing.`,
    });

    push({
      sessionId,
      seq: seq++,
      type: 'turn.finished',
      status: isErrorTurn ? 'failed' : 'completed',
      ...(isErrorTurn && {error: 'Tool failed'}),
      usage: {inputTokens: 5000 + t * 100, outputTokens: 400},
      durationMs: 1200,
    });
  }

  return events;
}

describe('Thread tail loading & pagination across all event types (Postgres + HTTP RemoteStorage)', () => {
  it('loads bounded tail and pages backward losslessly across 80 rich turns with tools, subagents, approvals, and >32KiB async gzip', async () => {
    const sql = await openLocalPostgres();
    openDbs.push(sql);
    await migrate(sql);

    // Verify migration 16 partial index exists alongside migration 15.
    const idxRows = await sql.query<{indexname: string; indexdef: string}>(
      `select indexname, indexdef from pg_indexes
       where tablename = 'thread_events'
         and indexname in ('thread_events_turn_finished_idx', 'thread_events_turn_started_idx')
       order by indexname`,
    );

    assert.deepEqual(
      idxRows.map(r => r.indexname),
      ['thread_events_turn_finished_idx', 'thread_events_turn_started_idx'],
    );

    const backing = pgStorage(sql);
    const groundTruth = buildRichThreadEvents('rich-thread', 80);
    assert.ok(
      groundTruth.length > INITIAL_EVENT_TAIL * 2,
      `expected >${INITIAL_EVENT_TAIL * 2} events, got ${groundTruth.length}`,
    );

    await backing.threadLog.write('rich-thread', {
      history: [],
      events: groundTruth,
    });

    // Use a fresh PgStorage instance so readEventTail hits Postgres directly (not the write-through text cache).
    const coldBacking = pgStorage(sql);
    const {url: serverUrl, stats} = await startStorageHttpServer(coldBacking);
    const remote = createRemoteStorage({
      serverUrl,
      token: 'test-token',
      cacheTtlMs: 0,
    });

    const tail = await remote.threadLog.readEventTail!(
      'rich-thread',
      INITIAL_EVENT_TAIL,
    );

    assert.ok(
      stats.asyncGzipCount >= 1,
      'tail response >32 KiB should exercise async gzip path',
    );

    assert.equal(tail.total, groundTruth.length);
    assert.ok(tail.events.length >= INITIAL_EVENT_TAIL);
    assert.ok(tail.events.length < groundTruth.length);
    assert.equal(
      tail.events[0]!.type,
      'turn.started',
      'initial tail must align to turn.started and never split a turn',
    );

    const expectedStart = groundTruth.length - tail.events.length;
    assert.deepEqual(
      tail.events,
      projectEventsForView(groundTruth.slice(expectedStart)),
    );

    // Every oversized tool call omitted from the tail must hydrate losslessly via readEventsBySeqs.
    const omittedInTail = tail.events.filter(
      e =>
        (e.type === 'tool.started' || e.type === 'tool.finished') &&
        e.detailsOmitted &&
        e.detailSeqs?.length,
    );

    assert.ok(
      omittedInTail.length >= 1,
      'rich turns with 24 KiB tool outputs should project with detailsOmitted',
    );

    for (const ev of omittedInTail) {
      if (ev.type !== 'tool.finished') continue;
      const hydrated = await remote.threadLog.readEventsBySeqs!(
        'rich-thread',
        ev.detailSeqs!,
      );

      const detail = extractToolCallDetail(hydrated);
      const orig = groundTruth.find(g => g.seq === ev.seq);
      assert.equal(
        detail?.output,
        orig?.type === 'tool.finished' ? orig.output : undefined,
      );
    }

    const expectedOmitted = groundTruth
      .slice(0, expectedStart)
      .filter(e => e.type === 'turn.finished').length;

    assert.equal(tail.omittedFinishedTurns, expectedOmitted);

    // Page backward until hasMore === false and verify full reconstruction.
    const pages: CoreEvent[][] = [tail.events];
    let earliestSeq = tail.events[0]!.seq;
    let prevOmitted = tail.omittedFinishedTurns ?? 0;
    let pageCount = 0;

    while (true) {
      const page = await remote.threadLog.readEventsBefore!(
        'rich-thread',
        earliestSeq,
        EARLIER_EVENT_PAGE,
      );

      pageCount++;
      assert.ok(page.events.length > 0, 'each earlier page must be non-empty');
      assert.equal(
        page.events[0]!.type,
        'turn.started',
        'every earlier page must align to turn.started',
      );

      const omitted = page.omittedFinishedTurns ?? 0;
      assert.ok(
        omitted < prevOmitted,
        'omittedFinishedTurns must strictly decrease on each page',
      );

      pages.unshift(page.events);
      earliestSeq = page.events[0]!.seq;
      prevOmitted = omitted;

      if (!page.hasMore) {
        assert.equal(omitted, 0);
        break;
      }
    }

    assert.ok(pageCount >= 2, 'should take multiple pages to cover 80 turns');
    const reconstructed = pages.flat();
    assert.equal(reconstructed.length, groundTruth.length);
    assert.deepEqual(reconstructed, projectEventsForView(groundTruth));
    // Full raw log in Postgres remains completely lossless.
    const rawAll = await coldBacking.threadLog.readEvents('rich-thread');
    assert.deepEqual(rawAll, groundTruth);

    await remote.close();
  });

  it('never splits a single giant tool-heavy turn (>500 events) on tail load', async () => {
    const sql = await openLocalPostgres();
    openDbs.push(sql);
    await migrate(sql);

    const backing = pgStorage(sql);
    const sessionId = 'giant-turn';
    const events: CoreEvent[] = [];
    let seq = 0;

    // 5 small turns first.
    for (let t = 0; t < 5; t++) {
      events.push(
        CoreEvent.parse({
          sessionId,
          seq: seq++,
          type: 'turn.started',
          at: 1000 + t,
          text: `Small turn ${t}`,
        }),
        CoreEvent.parse({
          sessionId,
          seq: seq++,
          type: 'assistant.delta',
          text: `Reply ${t}`,
        }),
        CoreEvent.parse({
          sessionId,
          seq: seq++,
          type: 'turn.finished',
          status: 'completed',
          usage: {inputTokens: 100, outputTokens: 20},
        }),
      );
    }

    // 1 giant turn with 250 tool calls (503 events in a single turn > INITIAL_EVENT_TAIL = 400).
    const giantStartIdx = events.length;
    events.push(
      CoreEvent.parse({
        sessionId,
        seq: seq++,
        type: 'turn.started',
        at: 2000,
        text: 'Giant refactor turn',
      }),
    );

    for (let c = 0; c < 250; c++) {
      events.push(
        CoreEvent.parse({
          sessionId,
          seq: seq++,
          type: 'tool.started',
          callId: `giant-${c}`,
          tool: 'edit_file',
          input: {path: `src/file-${c}.ts`},
        }),
        CoreEvent.parse({
          sessionId,
          seq: seq++,
          type: 'tool.finished',
          callId: `giant-${c}`,
          ok: true,
          summary: `Edited src/file-${c}.ts`,
        }),
      );
    }

    events.push(
      CoreEvent.parse({
        sessionId,
        seq: seq++,
        type: 'assistant.delta',
        text: 'Done refactoring 250 files.',
      }),
      CoreEvent.parse({
        sessionId,
        seq: seq++,
        type: 'turn.finished',
        status: 'completed',
        usage: {inputTokens: 100_000, outputTokens: 8000},
      }),
    );

    await backing.threadLog.write(sessionId, {history: [], events});

    const coldBacking = pgStorage(sql);
    const {url: serverUrl} = await startStorageHttpServer(coldBacking);
    const remote = createRemoteStorage({
      serverUrl,
      token: 'tok',
      cacheTtlMs: 0,
    });

    const tail = await remote.threadLog.readEventTail!(
      sessionId,
      INITIAL_EVENT_TAIL,
    );

    assert.equal(tail.events[0]!.type, 'turn.started');
    assert.equal(
      tail.events[0]!.type === 'turn.started' ? tail.events[0]!.text : '',
      'Giant refactor turn',
    );

    assert.equal(tail.omittedFinishedTurns, 5);
    assert.deepEqual(tail.events, events.slice(giantStartIdx));

    // One earlier page should fetch all 5 preceding small turns completely.
    const earlier = await remote.threadLog.readEventsBefore!(
      sessionId,
      tail.events[0]!.seq,
      EARLIER_EVENT_PAGE,
    );

    assert.equal(earlier.hasMore, false);
    assert.equal(earlier.omittedFinishedTurns, 0);
    assert.deepEqual([...earlier.events, ...tail.events], events);

    await remote.close();
  });

  it('loads an ordinary 18-turn coding thread completely in one tail RPC with 0 omitted turns', async () => {
    const sql = await openLocalPostgres();
    openDbs.push(sql);
    await migrate(sql);

    const backing = pgStorage(sql);
    const events = buildRichThreadEvents('normal-thread', 18);
    assert.ok(
      events.length <= INITIAL_EVENT_TAIL,
      `18 ordinary turns (${events.length} events) should fit within INITIAL_EVENT_TAIL (${INITIAL_EVENT_TAIL})`,
    );

    await backing.threadLog.write('normal-thread', {history: [], events});

    const coldBacking = pgStorage(sql);
    const {url: serverUrl} = await startStorageHttpServer(coldBacking);
    const remote = createRemoteStorage({
      serverUrl,
      token: 'tok',
      cacheTtlMs: 0,
    });

    const tail = await remote.threadLog.readEventTail!(
      'normal-thread',
      INITIAL_EVENT_TAIL,
    );

    assert.equal(tail.total, events.length);
    assert.equal(tail.events.length, events.length);
    assert.equal(tail.omittedFinishedTurns, 0);
    assert.deepEqual(tail.events, projectEventsForView(events));

    await remote.close();
  });

  it('bounds tail and earlier pages under heavy inline previews, oversized tool outputs, and single turns > MAX_TAIL_BYTES (cold SQL, warm cache, and in-memory)', async () => {
    const sql = await openLocalPostgres();
    openDbs.push(sql);
    await migrate(sql);

    const backing = pgStorage(sql);
    const sessionId = 'heavy-previews-and-outputs';
    const events: CoreEvent[] = [];
    let seq = 0;
    let at = 1_760_000_000_000;
    const push = (ev: CoreEvent) => events.push(CoreEvent.parse(ev));

    // 8 turns, each with:
    // - a 180 KiB inline show_page HTML preview (kept inline by projectEventsForView)
    // - a 250 KiB run_script output + 60 KiB scriptSteps output (stripped on view, hydrated on demand)
    // - Turn 3 has 4 inline show_page previews (~720 KiB > MAX_TAIL_BYTES in a single turn!)
    const bigHtml = (label: string) =>
      `<!doctype html><html><body><h1>${label}</h1><pre>` +
      'P'.repeat(180 * 1024) +
      '</pre></body></html>';

    for (let t = 0; t < 8; t++) {
      push({
        sessionId,
        seq: seq++,
        type: 'turn.started',
        at: (at += 1000),
        text: `Heavy turn ${t}: render preview and run heavy script`,
      });

      // Heavy run_script with 250 KiB output and 60 KiB scriptStep output
      const scriptCallId = `script-${t}`;
      push({
        sessionId,
        seq: seq++,
        type: 'tool.started',
        callId: scriptCallId,
        tool: 'run_script',
        at: (at += 50),
        input: {
          title: `Heavy script ${t}`,
          code: '// ' + 'c'.repeat(20 * 1024),
        },
      });

      push({
        sessionId,
        seq: seq++,
        type: 'tool.finished',
        callId: scriptCallId,
        ok: true,
        summary: `Finished heavy script ${t}`,
        output: `[turn ${t} output] ` + 'O'.repeat(250 * 1024),
        scriptSteps: [
          {
            tool: 'sh',
            subject: `step-${t}`,
            status: 'ok',
            output: `[step ${t}] ` + 'S'.repeat(60 * 1024),
          },
        ],
      });

      // Inline show_page preview(s): Turn 3 gets 4 (~720 KiB > MAX_TAIL_BYTES)
      const previewCount = t === 3 ? 4 : 1;

      for (let p = 0; p < previewCount; p++) {
        const pageCallId = `page-${t}-${p}`;
        push({
          sessionId,
          seq: seq++,
          type: 'tool.started',
          callId: pageCallId,
          tool: 'show_page',
          at: (at += 50),
          input: {
            title: `Preview ${t}-${p}`,
            html: bigHtml(`Turn ${t} Preview ${p}`),
          },
        });

        push({
          sessionId,
          seq: seq++,
          type: 'tool.finished',
          callId: pageCallId,
          ok: true,
          summary: `Rendered preview ${t}-${p}`,
          output: 'Showing page in chat.',
        });
      }

      // Inline show_view card
      const viewCallId = `view-${t}`;
      push({
        sessionId,
        seq: seq++,
        type: 'tool.started',
        callId: viewCallId,
        tool: 'show_view',
        at: (at += 50),
        input: {
          title: `Summary card ${t}`,
          spec: {kind: 'rows', rows: [{label: 'Turn', value: String(t)}]},
        },
      });

      push({
        sessionId,
        seq: seq++,
        type: 'tool.finished',
        callId: viewCallId,
        ok: true,
        summary: 'Shown card',
      });

      push({
        sessionId,
        seq: seq++,
        type: 'assistant.delta',
        text: `Completed heavy turn ${t} with previews and large outputs.`,
      });

      push({
        sessionId,
        seq: seq++,
        type: 'turn.finished',
        status: 'completed',
        usage: {inputTokens: 20_000 + t * 1000, outputTokens: 500},
      });
    }

    await backing.threadLog.write(sessionId, {history: [], events});

    const verifyFullPaging = async (
      label: string,
      readTail: () => Promise<{
        events: CoreEvent[];
        total: number;
        omittedFinishedTurns?: number;
      }>,
      readBefore: (beforeSeq: number) => Promise<{
        events: CoreEvent[];
        hasMore: boolean;
        omittedFinishedTurns?: number;
      }>,
      readBySeqs: (seqs: readonly number[]) => Promise<CoreEvent[]>,
    ) => {
      const tail = await readTail();
      assert.ok(
        tail.events.length < events.length,
        `${label}: byte budget must trim initial tail even when total event count (${events.length}) < INITIAL_EVENT_TAIL (${INITIAL_EVENT_TAIL})`,
      );

      assert.ok(
        JSON.stringify(tail.events).length <= MAX_TAIL_BYTES,
        `${label}: initial tail must fit within MAX_TAIL_BYTES`,
      );

      assert.equal(tail.events[0]!.type, 'turn.started');

      const pages: CoreEvent[][] = [tail.events];
      let earliestSeq = tail.events[0]!.seq;
      let prevOmitted = tail.omittedFinishedTurns ?? 0;
      let pageCount = 0;

      while (true) {
        const page = await readBefore(earliestSeq);
        pageCount++;
        assert.ok(
          page.events.length > 0,
          `${label}: page ${pageCount} non-empty`,
        );

        assert.equal(page.events[0]!.type, 'turn.started');
        assert.ok(
          page.events[0]!.seq < earliestSeq,
          `${label}: earliestSeq must strictly decrease on every page`,
        );

        const turnsInPage = page.events.filter(
          e => e.type === 'turn.started',
        ).length;

        const pageBytes = JSON.stringify(page.events).length;

        if (turnsInPage > 1) {
          assert.ok(
            pageBytes <= MAX_TAIL_BYTES,
            `${label}: multi-turn earlier page (${turnsInPage} turns, ${pageBytes} B) must fit within MAX_TAIL_BYTES`,
          );
        }

        const omitted = page.omittedFinishedTurns ?? 0;
        assert.ok(
          omitted < prevOmitted,
          `${label}: omittedFinishedTurns must strictly decrease (${omitted} < ${prevOmitted})`,
        );

        // Verify show_page stayed inline and run_script output was omitted + hydrates losslessly
        const pageStarts = page.events.filter(
          e => e.type === 'tool.started' && e.tool === 'show_page',
        );

        for (const ps of pageStarts) {
          assert.equal(
            ps.type === 'tool.started' && ps.detailsOmitted,
            undefined,
          );
        }

        const scriptFinishes = page.events.filter(
          e =>
            e.type === 'tool.finished' &&
            e.detailsOmitted === true &&
            e.detailSeqs?.length,
        );

        assert.ok(
          scriptFinishes.length >= 1,
          `${label}: heavy run_script outputs must be omitted on earlier pages too`,
        );

        for (const sf of scriptFinishes) {
          if (sf.type !== 'tool.finished') continue;
          const hydrated = extractToolCallDetail(
            await readBySeqs(sf.detailSeqs!),
          );

          const orig = events.find(g => g.seq === sf.seq);
          assert.equal(
            hydrated?.output,
            orig?.type === 'tool.finished' ? orig.output : undefined,
          );

          assert.deepEqual(
            hydrated?.scriptSteps,
            orig?.type === 'tool.finished' ? orig.scriptSteps : undefined,
          );
        }

        pages.unshift(page.events);
        earliestSeq = page.events[0]!.seq;
        prevOmitted = omitted;

        if (!page.hasMore) {
          assert.equal(omitted, 0);
          break;
        }
      }

      assert.ok(
        pageCount >= 3,
        `${label}: heavy previews should split into multiple bounded pages (got ${pageCount})`,
      );

      assert.deepEqual(pages.flat(), projectEventsForView(events));
    };

    // 1. Cold Postgres over HTTP RemoteStorage
    const coldBacking = pgStorage(sql);
    const {url: serverUrl} = await startStorageHttpServer(coldBacking);
    const remote = createRemoteStorage({
      serverUrl,
      token: 'tok',
      cacheTtlMs: 0,
    });

    await verifyFullPaging(
      'cold-sql-remote',
      () => remote.threadLog.readEventTail!(sessionId, INITIAL_EVENT_TAIL),
      beforeSeq =>
        remote.threadLog.readEventsBefore!(
          sessionId,
          beforeSeq,
          EARLIER_EVENT_PAGE,
        ),
      seqs => remote.threadLog.readEventsBySeqs!(sessionId, seqs),
    );

    await remote.close();

    // 2. Warm write-through text cache in PgThreadLog (backing already wrote it!)
    await verifyFullPaging(
      'warm-pg-cache',
      () => backing.threadLog.readEventTail!(sessionId, INITIAL_EVENT_TAIL),
      beforeSeq =>
        backing.threadLog.readEventsBefore!(
          sessionId,
          beforeSeq,
          EARLIER_EVENT_PAGE,
        ),
      seqs => backing.threadLog.readEventsBySeqs!(sessionId, seqs),
    );

    // 3. In-memory live thread path via earlierEventsPage()
    const inMemTail = await backing.threadLog.readEventTail!(
      sessionId,
      INITIAL_EVENT_TAIL,
    );

    await verifyFullPaging(
      'in-memory-live',
      async () => inMemTail,
      async beforeSeq =>
        earlierEventsPage(events, beforeSeq, EARLIER_EVENT_PAGE),
      async seqs => {
        const want = new Set(seqs);

        return events.filter(e => want.has(e.seq));
      },
    );
  });
});
