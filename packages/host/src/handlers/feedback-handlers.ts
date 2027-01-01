import {randomUUID} from 'node:crypto';
import {closeSync, existsSync, openSync, readSync, statSync} from 'node:fs';
import {join} from 'node:path';

import type {
  FeedbackDiagnosticReport,
  FeedbackTraceEntry,
} from '@n8n-werk/protocol/host-api/feedback';

import type {AppContext} from '../app-context';
import type {Handlers} from '../dispatcher';
import {
  buildFeedbackEnvelope,
  createFeedbackDelivery,
  createInterviewDelivery,
  type FeedbackDelivery,
} from '../feedback/feedback-delivery';
import {redactPersonalData} from '../pii-scan';
import {Scrubber} from '../thread-bundle/scrub';

/** Cap startup.log tail at 16 KB so feedback webhook payloads stay small and fast. */
const MAX_LOG_TAIL_BYTES = 16 * 1024;
/** Cap active-thread trace to the most recent 60 operational events. */
const MAX_TRACE_EVENTS = 60;
/** Event types that carry raw user/assistant prose rather than operational traces. */
const SKIP_TRACE_TYPES = new Set([
  'text.delta',
  'reasoning.delta',
  'user.message',
  'assistant.message',
]);

function readLogTail(path: string): string | null {
  if (!existsSync(path)) return null;

  try {
    const size = statSync(path).size;
    if (size === 0) return null;
    const len = Math.min(size, MAX_LOG_TAIL_BYTES);
    const buf = Buffer.alloc(len);
    const fd = openSync(path, 'r');

    try {
      readSync(fd, buf, 0, len, size - len);
    } finally {
      closeSync(fd);
    }

    const text = buf.toString('utf8');
    if (size <= MAX_LOG_TAIL_BYTES) return text;
    const nl = text.indexOf('\n');

    return nl >= 0 ? text.slice(nl + 1) : text;
  } catch {
    return null;
  }
}

function scrubDiagnosticText(
  scrub: Scrubber,
  value: string,
  where: string,
): string {
  return redactPersonalData(scrub.text(value, where));
}

function summarizeTraceEvents(
  rawEvents: readonly unknown[],
  scrub: Scrubber,
): FeedbackTraceEntry[] {
  const entries: FeedbackTraceEntry[] = [];

  for (const raw of rawEvents) {
    if (!raw || typeof raw !== 'object') continue;
    const ev = raw as Record<string, unknown>;
    const type = typeof ev.type === 'string' ? ev.type : null;
    if (!type || SKIP_TRACE_TYPES.has(type)) continue;

    const entry: FeedbackTraceEntry = {type};
    const tool =
      typeof ev.tool === 'string'
        ? ev.tool
        : typeof ev.toolName === 'string'
          ? ev.toolName
          : undefined;

    if (tool) {
      // Never leak user-configured MCP server names through mcp__<server>__<tool> names.
      entry.tool = tool.startsWith('mcp__') ? 'mcp' : tool;
    }

    if (typeof ev.status === 'string') entry.status = ev.status;
    if (typeof ev.ok === 'boolean') entry.ok = ev.ok;

    const rawErr =
      typeof ev.error === 'string'
        ? ev.error
        : typeof ev.message === 'string' && type.includes('error')
          ? ev.message
          : undefined;

    if (rawErr) {
      entry.error = scrubDiagnosticText(scrub, rawErr, 'trace').slice(0, 300);
    }

    entries.push(entry);
  }

  return entries.slice(-MAX_TRACE_EVENTS);
}

function disabledDelivery(
  message: string,
): FeedbackDelivery<{submissionId: string}> {
  return {
    configured: false,
    submit: async envelope => ({
      submissionId: envelope.submissionId,
      status: 'rejected',
      reason: 'invalid_configuration',
      message,
    }),
  };
}

/** Runs `create`, or on invalid configuration returns a delivery that rejects everything and says why. */
function deliveryOrDisabled<T extends {submissionId: string}>(
  create: () => FeedbackDelivery<T>,
): FeedbackDelivery<T> {
  try {
    return create();
  } catch (err) {
    const message =
      err instanceof Error ? err.message : 'Invalid feedback configuration.';

    console.warn(
      `[feedback] Invalid feedback configuration; feedback disabled: ${message}`,
    );

    return disabledDelivery(message);
  }
}

/** Builds an anonymized diagnostic report with runtime metadata, scrubbed startup.log tail, and scrubbed active-thread trace. */
export async function collectDiagnosticReport(
  ctx: AppContext,
): Promise<FeedbackDiagnosticReport> {
  const credentials = ctx.settings?.credentials ?? [];
  const models = ctx.settings?.models ?? [];
  const servers = ctx.mcp?.view?.().servers ?? [];
  const projects = ctx.store?.workspaces ?? [];
  const threads = ctx.store?.threads ?? [];

  const projectFolders = projects.flatMap(p =>
    (p.sources ?? []).flatMap(s => (s.kind === 'folder' ? [s.path] : [])),
  );

  const knownSecrets = [
    ...(ctx.mcp?.secretValues?.() ?? []),
    ...(ctx.settings?.secretValues?.() ?? []),
  ];

  const scrub = new Scrubber(
    {
      home: ctx.env.homeDir ?? '',
      projects: [...new Set(projectFolders)],
      thread: '',
    },
    knownSecrets,
  );

  let activeThreadTrace: FeedbackDiagnosticReport['activeThreadTrace'] = null;
  const activeThreadId = ctx.store?.activeThreadId ?? null;

  if (activeThreadId && ctx.store?.thread && ctx.store?.threadSources) {
    const meta = ctx.store.thread(activeThreadId);

    if (meta) {
      const sources = await ctx.store
        .threadSources(activeThreadId)
        .catch(() => null);

      if (sources) {
        const allEvents = [
          ...(sources.saved?.events ?? []),
          ...(sources.journal ?? []).flatMap(entry => entry.events ?? []),
        ];

        activeThreadTrace = {
          modelId: meta.modelId ?? null,
          eventCount: allEvents.length,
          recentEvents: summarizeTraceEvents(allEvents, scrub),
        };
      }
    }
  }

  const rawLog = ctx.env.dataDir
    ? readLogTail(join(ctx.env.dataDir, 'startup.log'))
    : null;

  const startupLogTail = rawLog
    ? scrubDiagnosticText(scrub, rawLog, 'logs/startup.log')
    : null;

  return {
    generatedAt: new Date().toISOString(),
    appVersion: ctx.env.app?.version ?? null,
    electronVersion: ctx.env.app?.electron ?? null,
    nodeVersion: process.versions.node,
    platform: `${process.platform}-${process.arch}`,
    source: ctx.env.desktop ? 'desktop' : 'web',
    development: process.env.NODE_ENV === 'development',
    policy: ctx.settings?.policy ?? null,
    network: ctx.settings?.network ?? null,
    providers: credentials.map(c => ({
      providerId: c.providerId,
      adapter: c.adapter,
    })),
    modelsEnabledCount: models.length,
    mcpServers: servers.map(s => ({
      transport: s.config.command ? 'stdio' : 'http',
      state: s.state,
      toolCount: s.tools.length,
    })),
    projectsCount: projects.length,
    threadsCount: threads.length,
    activeThreadTrace,
    startupLogTail,
    redactedSecretsCount: scrub.secrets,
  };
}

export function feedbackHandlers(
  ctx: AppContext,
  env: Record<string, string | undefined> = process.env,
): Pick<
  Handlers,
  'previewFeedbackReport' | 'submitFeedback' | 'requestInterview'
> {
  const delivery = deliveryOrDisabled(() => createFeedbackDelivery(env));
  const interviews = deliveryOrDisabled(() => createInterviewDelivery(env));

  // Hold up to 5 recently previewed diagnostic snapshots so submitting sends the exact bytes reviewed.
  const snapshots = new Map<
    string,
    {report: FeedbackDiagnosticReport; expiresAt: number}
  >();

  const sweepSnapshots = () => {
    const now = Date.now();

    for (const [id, entry] of snapshots) {
      if (entry.expiresAt <= now) snapshots.delete(id);
    }
  };

  return {
    previewFeedbackReport: async () => {
      sweepSnapshots();
      const report = await collectDiagnosticReport(ctx);
      const reportId = randomUUID();

      if (snapshots.size >= 5) {
        const oldest = snapshots.keys().next().value;
        if (oldest) snapshots.delete(oldest);
      }

      snapshots.set(reportId, {report, expiresAt: Date.now() + 3_600_000});

      return {...report, reportId};
    },

    submitFeedback: async input => {
      sweepSnapshots();
      let report: FeedbackDiagnosticReport | null = null;

      if (input.includeReport) {
        if (input.reportId) {
          const cached = snapshots.get(input.reportId);

          if (!cached) {
            return {
              submissionId: input.submissionId ?? randomUUID(),
              status: 'rejected',
              reason: 'report_expired',
              message:
                'The reviewed diagnostic report expired. Open Review again to inspect the latest report before sending.',
            };
          }

          report = cached.report;
        } else {
          report = await collectDiagnosticReport(ctx);
        }
      }

      const envelope = buildFeedbackEnvelope({
        category: input.category,
        feedback: input.feedback,
        submissionId: input.submissionId,
        source: ctx.env.desktop ? 'desktop' : 'web',
        appVersion: ctx.env.app?.version ?? null,
        platform: `${process.platform}-${process.arch}`,
        development: process.env.NODE_ENV === 'development',
        report,
        attachments: input.attachments,
        contactEmail: input.contactEmail,
      });

      return delivery.submit(envelope);
    },

    requestInterview: input =>
      interviews.submit({
        schemaVersion: 1,
        submissionId: input.submissionId,
        name: input.name,
        email: input.email,
      }),
  };
}
