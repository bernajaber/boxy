import {createHash, randomUUID} from 'node:crypto';

import {
  type FeedbackAttachmentInput,
  type FeedbackCategory,
  type FeedbackDiagnosticReport,
  type FeedbackReceipt,
  type InterviewRequestInput,
  MAX_FEEDBACK_ATTACHMENT_BYTES,
  MAX_FEEDBACK_ATTACHMENTS,
  MAX_FEEDBACK_TOTAL_ATTACHMENT_BYTES,
  MAX_FEEDBACK_ZIP_BYTES,
} from '@n8n-werk/protocol/host-api/feedback';

export const DEFAULT_FEEDBACK_URL =
  'https://internal.users.n8n.cloud/webhook/werk/feedback';

/** Apart from feedback, whose workflow files Linear issues and has a model read them. */
export const DEFAULT_INTERVIEW_URL =
  'https://internal.users.n8n.cloud/webhook/werk/user-interview';

const MAX_RECEIPT_BYTES = 8192;
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_UPLOAD_TIMEOUT_MS = 120_000;
const UPLOAD_TIMEOUT_THRESHOLD_BYTES = 256 * 1024;
const CONSERVATIVE_UPLOAD_BYTES_PER_SEC = 200 * 1024;

export function computeFeedbackRequestTimeoutMs(bodyBytes: number): number {
  if (bodyBytes <= UPLOAD_TIMEOUT_THRESHOLD_BYTES) return REQUEST_TIMEOUT_MS;
  const uploadMs = Math.ceil(
    (bodyBytes / CONSERVATIVE_UPLOAD_BYTES_PER_SEC) * 1000,
  );

  return Math.min(MAX_UPLOAD_TIMEOUT_MS, REQUEST_TIMEOUT_MS + uploadMs);
}

export type WireFeedbackCategory = 'bug' | 'feature' | 'other';
export type WireFeedbackSource = 'desktop' | 'local-web';

/** Base64-encoded file attachment matching Nod's n8n feedback intake webhook contract. */
export interface FeedbackFile {
  name: string;
  mimeType: string;
  data: string;
  sha256: string;
}

export interface FeedbackEnvelope {
  schemaVersion: 1;
  submissionId: string;
  category: WireFeedbackCategory;
  feedback: string;
  computerName: string | null;
  appVersion: string | null;
  appRelease: string | null;
  platform: string | null;
  development: boolean;
  source: WireFeedbackSource;
  appModified: boolean | null;
  report: FeedbackFile | null;
  attachments: FeedbackFile[];
  contactEmail?: string;
  payloadHash: string;
}

/** Only what's needed to contact someone: no app version, platform or install ID. */
export interface InterviewEnvelope extends InterviewRequestInput {
  schemaVersion: 1;
}

export interface FeedbackDelivery<
  T extends {submissionId: string} = FeedbackEnvelope,
> {
  configured: boolean;
  submit(envelope: T): Promise<FeedbackReceipt>;
}

function hasControlOrSpace(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return true;
  }

  return false;
}

/** Validates that a feedback or receipt URL is clean HTTPS without credentials, queries, or fragments. */
export function parseFeedbackUrl(value: unknown): URL {
  try {
    if (
      typeof value !== 'string' ||
      !/^https:\/\//i.test(value) ||
      hasControlOrSpace(value) ||
      /[\\?#]/.test(value) ||
      /%(?:2f|5c|2e|25)/i.test(value) ||
      /(?:^|\/)\.{1,2}(?:\/|$)/.test(value) ||
      /^https:\/\/[^/]*@/i.test(value)
    ) {
      throw new Error();
    }

    const url = new URL(value);
    decodeURIComponent(url.pathname);

    if (
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    ) {
      throw new Error();
    }

    return url;
  } catch {
    throw Object.assign(
      new Error(
        'Feedback URLs must use HTTPS without credentials, queries, or fragments.',
      ),
      {code: 'FEEDBACK_URL_INVALID'},
    );
  }
}

function sanitizeOptionalText(
  value: string | null | undefined,
  maxLength: number,
): string | null {
  if (typeof value !== 'string') return null;

  let clean = '';

  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f) clean += value[i];
  }

  const trimmed = clean.trim();
  if (!trimmed) return null;

  return trimmed.slice(0, maxLength);
}

function sanitizeAttachmentName(value: string): string {
  let clean = '';

  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    const ch = value[i];

    if (code >= 0x20 && code !== 0x7f && ch !== '/' && ch !== '\\') {
      clean += ch;
    }
  }

  const trimmed = clean.trim();

  return (trimmed || 'attachment').slice(0, 160);
}

function encodeAttachments(
  items: readonly FeedbackAttachmentInput[] | undefined,
): FeedbackFile[] {
  if (!items || items.length === 0) return [];

  if (items.length > MAX_FEEDBACK_ATTACHMENTS) {
    throw new Error(
      `You can attach at most ${MAX_FEEDBACK_ATTACHMENTS} files.`,
    );
  }

  let totalBytes = 0;
  const files: FeedbackFile[] = [];

  for (const item of items) {
    const bytes = Buffer.from(item.data, 'base64');

    if (bytes.length === 0) {
      throw new Error(`Attachment "${item.name}" is empty.`);
    }

    const maxBytes =
      item.mimeType === 'application/zip'
        ? MAX_FEEDBACK_ZIP_BYTES
        : MAX_FEEDBACK_ATTACHMENT_BYTES;

    if (bytes.length > maxBytes) {
      const limitMb = Math.round(maxBytes / (1024 * 1024));
      throw new Error(
        `Attachment "${item.name}" exceeds the ${limitMb} MB limit.`,
      );
    }

    totalBytes += bytes.length;

    if (totalBytes > MAX_FEEDBACK_TOTAL_ATTACHMENT_BYTES) {
      const totalMb = Math.round(
        MAX_FEEDBACK_TOTAL_ATTACHMENT_BYTES / (1024 * 1024),
      );

      throw new Error(`Total attachment size exceeds the ${totalMb} MB limit.`);
    }

    files.push({
      name: sanitizeAttachmentName(item.name),
      mimeType: item.mimeType,
      data: bytes.toString('base64'),
      sha256: createHash('sha256').update(bytes).digest('hex'),
    });
  }

  return files;
}

/** Builds a canonical feedback envelope matching the n8n feedback intake workflow contract. */
export function buildFeedbackEnvelope(input: {
  category: FeedbackCategory;
  feedback: string;
  submissionId?: string;
  source: 'desktop' | 'web';
  appVersion: string | null;
  appRelease?: string | null;
  platform: string;
  development: boolean;
  report?: FeedbackDiagnosticReport | null;
  attachments?: readonly FeedbackAttachmentInput[];
  contactEmail?: string | null;
}): FeedbackEnvelope {
  const submissionId = input.submissionId ?? randomUUID();
  const category: WireFeedbackCategory =
    input.category === 'idea' ? 'feature' : input.category;

  const source: WireFeedbackSource =
    input.source === 'web' ? 'local-web' : 'desktop';

  const feedback = input.feedback.trim();

  let reportFile: FeedbackFile | null = null;

  if (input.report) {
    const {reportId: _omitId, ...reportBody} = input.report;
    const json = JSON.stringify(reportBody, null, 2);
    const bytes = Buffer.from(json, 'utf8');
    reportFile = {
      name: 'werk-diagnostic-report.json',
      mimeType: 'application/json',
      data: bytes.toString('base64'),
      sha256: createHash('sha256').update(bytes).digest('hex'),
    };
  }

  const attachments = encodeAttachments(input.attachments);
  const contactEmail = sanitizeOptionalText(input.contactEmail, 254);

  const canonical = {
    schemaVersion: 1 as const,
    submissionId,
    category,
    feedback,
    computerName: null,
    appVersion: sanitizeOptionalText(input.appVersion, 100),
    appRelease: sanitizeOptionalText(input.appRelease, 200),
    platform: sanitizeOptionalText(input.platform, 100),
    development: input.development,
    source,
    appModified: null,
    report: reportFile,
    attachments,
    ...(contactEmail ? {contactEmail} : {}),
  };

  const payloadHash = createHash('sha256')
    .update(JSON.stringify(canonical))
    .digest('hex');

  return {
    ...canonical,
    payloadHash,
  };
}

function validateIssueUrl(
  raw: unknown,
  receiptPrefix: URL | undefined,
): string | undefined {
  if (typeof raw !== 'string') return undefined;

  let url: URL;

  try {
    url = parseFeedbackUrl(raw);
  } catch {
    return undefined;
  }

  if (receiptPrefix) {
    if (
      url.origin !== receiptPrefix.origin ||
      !url.pathname.startsWith(receiptPrefix.pathname) ||
      url.pathname.length <= receiptPrefix.pathname.length
    ) {
      return undefined;
    }

    return url.href;
  }

  if (
    url.origin !== 'https://linear.app' ||
    !/^\/n8n\/issue\/[A-Z]+-\d+(?:\/[^\s]*)?$/.test(url.pathname)
  ) {
    return undefined;
  }

  return url.href;
}

async function readBoundedText(response: Response): Promise<string | null> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;

  while (true) {
    const result = await reader.read();
    if (result.done) break;
    bytes += result.value.byteLength;

    if (bytes > MAX_RECEIPT_BYTES) {
      await reader.cancel();

      return null;
    }

    chunks.push(result.value);
  }

  return Buffer.concat(chunks).toString('utf8');
}

export interface FeedbackDeliveryOptions {
  enabled?: boolean;
  url?: string;
  token?: string;
  receiptUrlPrefix?: string;
  request?: typeof fetch;
}

/**
 * Posts bug reports and feature ideas to an n8n feedback webhook (matching Nod's intake pattern).
 * Accepts either a structured receipt (`{submissionId, status, issueUrl, message}`) or a plain 2xx response.
 */
export function createN8nFeedback<
  T extends {submissionId: string} = FeedbackEnvelope,
>(options: FeedbackDeliveryOptions): FeedbackDelivery<T> {
  const request = options.request ?? fetch;
  const endpoint =
    options.enabled !== false && options.url
      ? parseFeedbackUrl(options.url)
      : undefined;

  const receiptPrefix =
    endpoint && options.receiptUrlPrefix
      ? parseFeedbackUrl(options.receiptUrlPrefix)
      : undefined;

  if (
    receiptPrefix &&
    (receiptPrefix.pathname === '/' || !receiptPrefix.pathname.endsWith('/'))
  ) {
    throw Object.assign(
      new Error(
        'The feedback receipt prefix must name an issue collection ending in /.',
      ),
      {code: 'FEEDBACK_RECEIPT_PREFIX_INVALID'},
    );
  }

  async function submit(envelope: T): Promise<FeedbackReceipt> {
    const unknown: FeedbackReceipt = {
      submissionId: envelope.submissionId,
      status: 'unknown',
    };

    if (!endpoint) {
      return {
        submissionId: envelope.submissionId,
        status: 'rejected',
        message: 'Feedback delivery is disabled.',
      };
    }

    try {
      const body = JSON.stringify(envelope);
      const timeoutMs = computeFeedbackRequestTimeoutMs(
        Buffer.byteLength(body, 'utf8'),
      );

      const response = await request(endpoint, {
        method: 'POST',
        redirect: 'error',
        headers: {
          'content-type': 'application/json',
          ...(options.token ? {'x-werk-feedback-token': options.token} : {}),
        },
        body,
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (
        Number.isInteger(response.status) &&
        response.status >= 100 &&
        response.status <= 599
      ) {
        unknown.httpStatus = response.status;
      }

      if (response.status === 429) {
        return {
          submissionId: envelope.submissionId,
          status: 'rejected',
          reason: 'rate_limited',
          message: 'Please try again in a minute.',
          httpStatus: response.status,
        };
      }

      if (!response.ok && response.status !== 400) return unknown;

      const text = await readBoundedText(response);
      if (text === null) return unknown;

      const trimmed = text.trim();

      if (!trimmed) {
        return response.ok
          ? {
              submissionId: envelope.submissionId,
              status: 'submitted',
              httpStatus: response.status,
            }
          : unknown;
      }

      let parsed: Record<string, unknown>;

      try {
        const raw = JSON.parse(trimmed) as unknown;

        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
          return response.ok
            ? {
                submissionId: envelope.submissionId,
                status: 'submitted',
                httpStatus: response.status,
              }
            : unknown;
        }

        parsed = raw as Record<string, unknown>;
      } catch {
        return response.ok
          ? {
              submissionId: envelope.submissionId,
              status: 'submitted',
              httpStatus: response.status,
            }
          : unknown;
      }

      const message =
        typeof parsed.message === 'string' && parsed.message.length <= 1000
          ? parsed.message.trim() || undefined
          : undefined;

      // Structured receipt (matching Nod's n8n workflow response).
      if (typeof parsed.status === 'string') {
        const status = parsed.status;

        if (
          !['submitted', 'partial', 'unknown', 'rejected'].includes(status) ||
          (parsed.submissionId !== undefined &&
            parsed.submissionId !== envelope.submissionId) ||
          (!response.ok && status !== 'rejected')
        ) {
          return unknown;
        }

        const issueUrl = validateIssueUrl(parsed.issueUrl, receiptPrefix);

        return {
          submissionId: envelope.submissionId,
          status: status as FeedbackReceipt['status'],
          ...(unknown.httpStatus && {httpStatus: unknown.httpStatus}),
          ...(issueUrl && {issueUrl}),
          ...(message && {message}),
        };
      }

      if (!response.ok) return unknown;

      const issueUrl = validateIssueUrl(parsed.issueUrl, receiptPrefix);

      return {
        submissionId: envelope.submissionId,
        status: 'submitted',
        httpStatus: response.status,
        ...(issueUrl && {issueUrl}),
        ...(message && {message}),
      };
    } catch {
      return unknown;
    }
  }

  return {
    configured: Boolean(endpoint),
    submit,
  };
}

/** Creates feedback delivery from environment variables. Boxy sends nothing unless `WERK_FEEDBACK_URL` names a webhook. */
export function createFeedbackDelivery(
  env: Record<string, string | undefined> = process.env,
  request?: typeof fetch,
): FeedbackDelivery {
  const feedbackUrl = env.WERK_FEEDBACK_URL;
  const feedbackEnabled =
    Boolean(feedbackUrl) && env.WERK_FEEDBACK_ENABLED !== 'false';

  return createN8nFeedback({
    enabled: feedbackEnabled,
    url: feedbackUrl,
    token: env.WERK_FEEDBACK_TOKEN,
    receiptUrlPrefix:
      feedbackUrl === DEFAULT_FEEDBACK_URL
        ? undefined
        : env.WERK_FEEDBACK_RECEIPT_URL_PREFIX,
    request,
  });
}

/** Whether user-interview sign-ups have a valid, usable HTTPS webhook and feedback isn't explicitly disabled. */
export function isInterviewDeliveryEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  try {
    return createInterviewDelivery(env).configured;
  } catch {
    return false;
  }
}

/**
 * Creates delivery for user interview sign-ups; `WERK_INTERVIEW_URL` points it at another webhook. It has a token of its
 * own, so a private feedback webhook's token is never sent to it.
 */
export function createInterviewDelivery(
  env: Record<string, string | undefined> = process.env,
  request?: typeof fetch,
): FeedbackDelivery<InterviewEnvelope> {
  return createN8nFeedback<InterviewEnvelope>({
    enabled:
      Boolean(env.WERK_INTERVIEW_URL) && env.WERK_FEEDBACK_ENABLED !== 'false',
    url: env.WERK_INTERVIEW_URL,
    token: env.WERK_INTERVIEW_TOKEN,
    request,
  });
}
