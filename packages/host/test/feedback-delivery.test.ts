import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {describe, it} from 'node:test';

import {
  FeedbackSubmitInput,
  InterviewRequestInput,
} from '@n8n-werk/protocol/host-api/feedback';

import type {AppContext} from '../src/app-context';
import {
  buildFeedbackEnvelope,
  computeFeedbackRequestTimeoutMs,
  createFeedbackDelivery,
  createInterviewDelivery,
  isInterviewDeliveryEnabled,
  createN8nFeedback,
  DEFAULT_FEEDBACK_URL,
  DEFAULT_INTERVIEW_URL,
  parseFeedbackUrl,
} from '../src/feedback/feedback-delivery';
import {feedbackHandlers} from '../src/handlers/feedback-handlers';

const SAMPLE_ID = '11111111-2222-4333-8444-555555555555';

function makeEnvelope(
  overrides: Partial<Parameters<typeof buildFeedbackEnvelope>[0]> = {},
) {
  return buildFeedbackEnvelope({
    category: 'bug',
    feedback: 'Sidebar flickers when resizing.',
    submissionId: SAMPLE_ID,
    source: 'desktop',
    appVersion: '0.12.0',
    platform: 'darwin-arm64',
    development: false,
    ...overrides,
  });
}

describe('parseFeedbackUrl', () => {
  it('accepts clean HTTPS URLs', () => {
    assert.equal(
      parseFeedbackUrl(DEFAULT_FEEDBACK_URL).href,
      DEFAULT_FEEDBACK_URL,
    );
  });

  it('rejects non-HTTPS, credentials, queries, fragments, and traversal', () => {
    for (const bad of [
      'http://internal.users.n8n.cloud/webhook/werk/feedback',
      'https://user:pass@internal.users.n8n.cloud/webhook/werk/feedback',
      'https://internal.users.n8n.cloud/webhook/werk/feedback?foo=1',
      'https://internal.users.n8n.cloud/webhook/werk/feedback#hash',
      'https://internal.users.n8n.cloud/webhook/../feedback',
      'https://internal.users.n8n.cloud/webhook/%2e%2e/feedback',
    ]) {
      assert.throws(() => parseFeedbackUrl(bad));
    }
  });
});

describe('buildFeedbackEnvelope', () => {
  it('trims feedback, maps UI values to workflow schema, and hashes canonical fields', () => {
    const a = makeEnvelope({
      feedback: '  Great idea!  ',
      category: 'idea',
      source: 'web',
      appVersion: '   ',
    });

    const b = makeEnvelope({
      feedback: 'Great idea!',
      category: 'idea',
      source: 'web',
      appVersion: null,
    });

    assert.equal(a.feedback, 'Great idea!');
    assert.equal(a.category, 'feature');
    assert.equal(a.source, 'local-web');
    assert.equal(a.appVersion, null);
    assert.equal(a.payloadHash, b.payloadHash);
    assert.equal(a.schemaVersion, 1);
    assert.deepEqual(a.attachments, []);
    assert.equal(a.report, null);

    const expectedHash = createHash('sha256')
      .update(
        JSON.stringify({
          schemaVersion: 1,
          submissionId: a.submissionId,
          category: a.category,
          feedback: a.feedback,
          computerName: a.computerName,
          appVersion: a.appVersion,
          appRelease: a.appRelease,
          platform: a.platform,
          development: a.development,
          source: a.source,
          appModified: a.appModified,
          report: a.report,
          attachments: a.attachments,
        }),
      )
      .digest('hex');

    assert.equal(a.payloadHash, expectedHash);
  });
});

describe('createN8nFeedback', () => {
  it('posts the envelope with optional token header and parses a Linear receipt', async () => {
    let seenUrl = '';
    let seenHeaders: Record<string, string> = {};
    let seenBody = '';

    const delivery = createN8nFeedback({
      url: DEFAULT_FEEDBACK_URL,
      token: 'secret-token',
      request: async (input, init) => {
        seenUrl = String(input);
        seenHeaders = (init?.headers ?? {}) as Record<string, string>;
        seenBody = String(init?.body ?? '');

        return new Response(
          JSON.stringify({
            submissionId: SAMPLE_ID,
            status: 'submitted',
            issueUrl: 'https://linear.app/n8n/issue/LAB-9999/sidebar-flicker',
            message: 'Logged in Linear.',
          }),
          {status: 200, headers: {'content-type': 'application/json'}},
        );
      },
    });

    const envelope = makeEnvelope();
    const receipt = await delivery.submit(envelope);

    assert.equal(seenUrl, DEFAULT_FEEDBACK_URL);
    assert.equal(seenHeaders['x-werk-feedback-token'], 'secret-token');
    assert.deepEqual(JSON.parse(seenBody), envelope);
    assert.deepEqual(receipt, {
      submissionId: SAMPLE_ID,
      status: 'submitted',
      httpStatus: 200,
      issueUrl: 'https://linear.app/n8n/issue/LAB-9999/sidebar-flicker',
      message: 'Logged in Linear.',
    });
  });

  it('drops untrusted issueUrl domains from receipts', async () => {
    const delivery = createN8nFeedback({
      url: DEFAULT_FEEDBACK_URL,
      request: async () =>
        new Response(
          JSON.stringify({
            submissionId: SAMPLE_ID,
            status: 'submitted',
            issueUrl: 'https://evil.example.com/issue/1',
          }),
          {status: 200},
        ),
    });

    const receipt = await delivery.submit(makeEnvelope());
    assert.equal(receipt.status, 'submitted');
    assert.equal(receipt.issueUrl, undefined);
  });

  it('treats plain 200 webhook responses as submitted', async () => {
    const delivery = createN8nFeedback({
      url: DEFAULT_FEEDBACK_URL,
      request: async () => new Response('{"ok":true}', {status: 200}),
    });

    const receipt = await delivery.submit(makeEnvelope());
    assert.deepEqual(receipt, {
      submissionId: SAMPLE_ID,
      status: 'submitted',
      httpStatus: 200,
    });
  });

  it('returns rate_limited on HTTP 429', async () => {
    const delivery = createN8nFeedback({
      url: DEFAULT_FEEDBACK_URL,
      request: async () => new Response('', {status: 429}),
    });

    const receipt = await delivery.submit(makeEnvelope());
    assert.deepEqual(receipt, {
      submissionId: SAMPLE_ID,
      status: 'rejected',
      reason: 'rate_limited',
      message: 'Please try again in a minute.',
      httpStatus: 429,
    });
  });

  it('returns unknown on 500 or network error', async () => {
    const delivery500 = createN8nFeedback({
      url: DEFAULT_FEEDBACK_URL,
      request: async () => new Response('boom', {status: 500}),
    });

    assert.deepEqual(await delivery500.submit(makeEnvelope()), {
      submissionId: SAMPLE_ID,
      status: 'unknown',
      httpStatus: 500,
    });

    const deliveryErr = createN8nFeedback({
      url: DEFAULT_FEEDBACK_URL,
      request: async () => {
        throw new Error('offline');
      },
    });

    assert.deepEqual(await deliveryErr.submit(makeEnvelope()), {
      submissionId: SAMPLE_ID,
      status: 'unknown',
    });
  });

  it('returns rejected when disabled via env', async () => {
    const delivery = createFeedbackDelivery({WERK_FEEDBACK_ENABLED: 'false'});
    assert.equal(delivery.configured, false);
    const receipt = await delivery.submit(makeEnvelope());
    assert.equal(receipt.status, 'rejected');
  });
});

describe('user interview sign-ups', () => {
  const details = {
    submissionId: SAMPLE_ID,
    name: 'Sam Doe',
    email: 'sam@example.com',
  };

  it('posts only the name and email, to their own webhook', async t => {
    const calls: {url: string; body: unknown}[] = [];

    t.mock.method(
      globalThis,
      'fetch',
      async (url: unknown, init: RequestInit) => {
        calls.push({url: String(url), body: JSON.parse(String(init.body))});

        return Response.json({submissionId: SAMPLE_ID, status: 'submitted'});
      },
    );

    const receipt = await createInterviewDelivery({
      WERK_INTERVIEW_URL: DEFAULT_INTERVIEW_URL,
    }).submit({schemaVersion: 1, ...details});

    assert.equal(receipt.status, 'submitted');
    assert.notEqual(DEFAULT_INTERVIEW_URL, DEFAULT_FEEDBACK_URL);
    assert.deepEqual(calls, [
      {url: DEFAULT_INTERVIEW_URL, body: {schemaVersion: 1, ...details}},
    ]);
  });

  it('sends nothing unless a webhook is named', async t => {
    const fetch = t.mock.method(globalThis, 'fetch', async () =>
      assert.fail('should not send'),
    );

    const ctx = {
      env: {desktop: true, app: {version: '0.12.0'}},
    } as unknown as AppContext;

    const receipt = await feedbackHandlers(ctx, {}).requestInterview(details);
    assert.equal(receipt.status, 'rejected');
    assert.equal(createFeedbackDelivery({}).configured, false);
    assert.equal(fetch.mock.callCount(), 0);
  });

  it('sends nothing when feedback is disabled', async () => {
    const delivery = createInterviewDelivery(
      {
        WERK_INTERVIEW_URL: DEFAULT_INTERVIEW_URL,
        WERK_FEEDBACK_ENABLED: 'false',
      },
      () => assert.fail('should not send'),
    );

    const receipt = await delivery.submit({schemaVersion: 1, ...details});
    assert.equal(receipt.status, 'rejected');
  });

  it('sends its own token, never the feedback one', async () => {
    const tokens: (string | null)[] = [];

    const request = (async (_url: unknown, init: RequestInit) => {
      tokens.push(new Headers(init.headers).get('x-werk-feedback-token'));

      return Response.json({submissionId: SAMPLE_ID, status: 'submitted'});
    }) as typeof fetch;

    const feedbackOnly = {
      WERK_INTERVIEW_URL: DEFAULT_INTERVIEW_URL,
      WERK_FEEDBACK_TOKEN: 'feedback-token',
    };

    const both = {...feedbackOnly, WERK_INTERVIEW_TOKEN: 'interview-token'};

    for (const env of [feedbackOnly, both])
      await createInterviewDelivery(env, request).submit({
        schemaVersion: 1,
        ...details,
      });

    assert.deepEqual(tokens, [null, 'interview-token']);
  });

  it('isInterviewDeliveryEnabled requires a valid HTTPS WERK_INTERVIEW_URL and feedback not disabled', () => {
    assert.equal(isInterviewDeliveryEnabled({}), false);
    assert.equal(isInterviewDeliveryEnabled({WERK_INTERVIEW_URL: ''}), false);

    assert.equal(
      isInterviewDeliveryEnabled({
        WERK_INTERVIEW_URL: 'http://insecure.example/interview',
      }),
      false,
    );

    assert.equal(
      isInterviewDeliveryEnabled({
        WERK_INTERVIEW_URL: 'not-a-url',
      }),
      false,
    );

    assert.equal(
      isInterviewDeliveryEnabled({
        WERK_INTERVIEW_URL: `${DEFAULT_INTERVIEW_URL}?token=1`,
      }),
      false,
    );

    assert.equal(
      isInterviewDeliveryEnabled({
        WERK_INTERVIEW_URL: DEFAULT_INTERVIEW_URL,
        WERK_FEEDBACK_ENABLED: 'false',
      }),
      false,
    );

    assert.equal(
      isInterviewDeliveryEnabled({WERK_INTERVIEW_URL: DEFAULT_INTERVIEW_URL}),
      true,
    );

    // Manual delivery creation still surfaces invalid-URL diagnostics instead of silently disabling.
    assert.throws(
      () =>
        createInterviewDelivery({
          WERK_INTERVIEW_URL: 'http://insecure.example/interview',
        }),
      {code: 'FEEDBACK_URL_INVALID'},
    );
  });

  it('trims details and rejects an invalid email', () => {
    const parsed = InterviewRequestInput.parse({
      ...details,
      email: ' sam@example.com ',
    });

    assert.equal(parsed.email, 'sam@example.com');
    assert.equal(
      InterviewRequestInput.safeParse({...details, email: 'sam@'}).success,
      false,
    );
  });
});

describe('feedbackHandlers', () => {
  it('does not throw on invalid feedback env config and returns a rejected receipt', async () => {
    const ctx = {env: {app: {version: '0.12.0'}}} as AppContext;
    const handlers = feedbackHandlers(ctx, {
      WERK_FEEDBACK_URL: 'http://localhost:5678/webhook/feedback',
    });

    const receipt = await handlers.submitFeedback({
      category: 'bug',
      feedback: 'Test report',
      submissionId: SAMPLE_ID,
    });

    assert.equal(receipt.submissionId, SAMPLE_ID);
    assert.equal(receipt.status, 'rejected');
    assert.equal(receipt.reason, 'invalid_configuration');
    assert.match(receipt.message ?? '', /HTTPS/);
  });

  it('builds an anonymized diagnostic report for preview and omits PII', async () => {
    const ctx = {
      env: {desktop: true, app: {version: '0.12.0', electron: '35.0.0'}},
      settings: {
        policy: 'auto',
        network: 'git',
        credentials: [
          {
            id: 'c1',
            name: 'My Secret Key',
            providerId: 'anthropic',
            adapter: 'anthropic',
          },
        ],
        models: [{id: 'claude-sonnet'}],
      },
      mcp: {
        view: () => ({
          servers: [
            {
              name: 'private-server',
              config: {url: 'https://secret.example.com/mcp'},
              state: 'connected',
              tools: [{name: 'tool1'}],
            },
          ],
          secrets: [],
          problems: [],
        }),
      },
      store: {workspaces: [{id: 'p1'}], threads: [{id: 't1'}, {id: 't2'}]},
    } as unknown as AppContext;

    const handlers = feedbackHandlers(ctx, {});
    const report = await handlers.previewFeedbackReport();
    const serialized = JSON.stringify(report);

    assert.equal(report.appVersion, '0.12.0');
    assert.equal(report.electronVersion, '35.0.0');
    assert.equal(report.source, 'desktop');
    assert.equal(report.modelsEnabledCount, 1);
    assert.equal(report.projectsCount, 1);
    assert.equal(report.threadsCount, 2);
    assert.deepEqual(report.providers, [
      {providerId: 'anthropic', adapter: 'anthropic'},
    ]);

    assert.deepEqual(report.mcpServers, [
      {transport: 'http', state: 'connected', toolCount: 1},
    ]);

    assert.equal(serialized.includes('My Secret Key'), false);
    assert.equal(serialized.includes('private-server'), false);
    assert.equal(serialized.includes('secret.example.com'), false);
    assert.equal(report.activeThreadTrace, null);
    assert.equal(report.startupLogTail, null);
  });

  it('includes scrubbed active-thread trace events and omits user prose and secrets', async () => {
    const ctx = {
      env: {
        desktop: true,
        homeDir: '/Users/alice',
        app: {version: '0.12.0'},
      },
      settings: {
        policy: 'auto',
        network: 'git',
        credentials: [],
        models: [],
        secretValues: () => ['super-secret-api-token-12345'],
      },
      mcp: {
        view: () => ({servers: [], secrets: [], problems: []}),
        secretValues: () => [],
      },
      store: {
        projects: [],
        threads: [{id: 't1'}],
        activeThreadId: 't1',
        thread: () => ({id: 't1', modelId: 'claude-sonnet'}),
        threadSources: async () => ({
          saved: {
            events: [
              {type: 'user.message', text: 'Private prompt content'},
              {type: 'tool.started', tool: 'mcp__acme-private__payroll_lookup'},
              {
                type: 'tool.error',
                tool: 'run_command',
                error:
                  'Failed for alice@example.com at /Users/alice/code with token super-secret-api-token-12345',
              },
            ],
          },
          journal: [
            {
              events: [{type: 'tool.finished', tool: 'run_command', ok: true}],
            },
          ],
        }),
      },
    } as unknown as AppContext;

    const handlers = feedbackHandlers(ctx, {});
    const report = await handlers.previewFeedbackReport();
    const serialized = JSON.stringify(report);

    assert.ok(report.activeThreadTrace);
    assert.equal(report.activeThreadTrace.modelId, 'claude-sonnet');
    assert.equal(report.activeThreadTrace.eventCount, 4);
    assert.equal(report.activeThreadTrace.recentEvents.length, 3);
    assert.equal(
      report.activeThreadTrace.recentEvents[0]?.type,
      'tool.started',
    );

    assert.equal(report.activeThreadTrace.recentEvents[0]?.tool, 'mcp');

    assert.equal(report.activeThreadTrace.recentEvents[1]?.type, 'tool.error');
    assert.equal(
      report.activeThreadTrace.recentEvents[2]?.type,
      'tool.finished',
    );

    assert.equal(report.redactedSecretsCount > 0, true);
    assert.equal(serialized.includes('Private prompt content'), false);
    assert.equal(serialized.includes('super-secret-api-token-12345'), false);
    assert.equal(serialized.includes('/Users/alice'), false);
    assert.equal(serialized.includes('alice@example.com'), false);
    assert.equal(serialized.includes('acme-private'), false);
    assert.equal(serialized.includes('payroll_lookup'), false);
    assert.ok(report.reportId);

    // Verify wire envelope encodes report as a base64 FeedbackFile with sha256.
    const env = makeEnvelope({report});
    assert.ok(env.report);
    assert.equal(env.report.name, 'werk-diagnostic-report.json');
    assert.equal(env.report.mimeType, 'application/json');
    const decoded = Buffer.from(env.report.data, 'base64').toString('utf8');
    assert.equal(
      env.report.sha256,
      createHash('sha256').update(decoded, 'utf8').digest('hex'),
    );

    assert.equal(decoded.includes('reportId'), false);
  });

  it('rejects submissions when a reviewed reportId has expired or been evicted', async () => {
    const ctx = {env: {app: {version: '0.12.0'}}} as AppContext;
    const handlers = feedbackHandlers(ctx, {});

    const receipt = await handlers.submitFeedback({
      category: 'bug',
      feedback: 'Test expired snapshot',
      submissionId: SAMPLE_ID,
      includeReport: true,
      reportId: '11111111-2222-4333-8444-555555555555',
    });

    assert.equal(receipt.submissionId, SAMPLE_ID);
    assert.equal(receipt.status, 'rejected');
    assert.equal(receipt.reason, 'report_expired');
  });

  it('encodes attachments with sha256, sanitizes names, and includes optional contactEmail in payloadHash', () => {
    const pngBytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
    ]);

    const env = makeEnvelope({
      attachments: [
        {
          name: 'dir/subscreen.png',
          mimeType: 'image/png',
          data: pngBytes.toString('base64'),
        },
      ],
      contactEmail: '  alex@example.com  ',
    });

    assert.equal(env.attachments.length, 1);
    assert.equal(env.attachments[0]?.name, 'dirsubscreen.png');
    assert.equal(env.attachments[0]?.mimeType, 'image/png');
    assert.equal(
      env.attachments[0]?.sha256,
      createHash('sha256').update(pngBytes).digest('hex'),
    );

    assert.equal(env.contactEmail, 'alex@example.com');

    // Omitting contactEmail omits the key so payloadHash stays backwards-compatible.
    const withoutEmail = makeEnvelope({contactEmail: '   '});
    assert.equal('contactEmail' in withoutEmail, false);

    // Rejects > 3 attachments and oversized non-zip files.
    assert.throws(() =>
      makeEnvelope({
        attachments: [1, 2, 3, 4].map(n => ({
          name: `file-${n}.txt`,
          mimeType: 'text/plain' as const,
          data: Buffer.from('hello').toString('base64'),
        })),
      }),
    );

    assert.throws(() =>
      makeEnvelope({
        attachments: [
          {
            name: 'huge.png',
            mimeType: 'image/png',
            data: Buffer.alloc(2 * 1024 * 1024 + 1, 1).toString('base64'),
          },
        ],
      }),
    );
  });

  it('validates FeedbackSubmitInput with attachments and optional contactEmail', () => {
    const ok = FeedbackSubmitInput.safeParse({
      category: 'bug',
      feedback: 'Screenshot attached',
      attachments: [
        {
          name: 'shot.png',
          mimeType: 'image/png',
          data: Buffer.from('abc').toString('base64'),
        },
      ],
      contactEmail: 'user@example.com',
    });

    assert.equal(ok.success, true);

    const badEmail = FeedbackSubmitInput.safeParse({
      category: 'bug',
      feedback: 'Bad email',
      contactEmail: 'not-an-email',
    });

    assert.equal(badEmail.success, false);
  });

  it('scales request timeout for larger attachment payloads', () => {
    assert.equal(computeFeedbackRequestTimeoutMs(4_096), 30_000);
    const zipBase64Bytes = Math.ceil((10 * 1024 * 1024 * 4) / 3);
    const zipTimeout = computeFeedbackRequestTimeoutMs(zipBase64Bytes);
    assert.ok(zipTimeout >= 90_000 && zipTimeout <= 120_000);
  });
});
