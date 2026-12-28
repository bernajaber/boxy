import assert from 'node:assert/strict';
import {createServer as createHttpServer} from 'node:http';
import {createServer as createNetServer} from 'node:net';
import {describe, it} from 'node:test';
import {gunzipSync} from 'node:zlib';

import {
  createScopedTelemetryClient,
  createTelemetryClient,
  noopTelemetry,
} from '../src/client.ts';
import {resolveNodeTelemetryConfig} from '../src/config.ts';
import {
  type BrowserClient,
  createPostHogBrowserAdapter,
} from '../src/posthog-browser.ts';
import {createPostHogNodeAdapter} from '../src/posthog-node.ts';
import {
  CompositeTelemetryAdapter,
  NoopTelemetryAdapter,
  type TelemetryAdapter,
} from '../src/types.ts';

function memoryAdapter(name = 'mem') {
  const events: Array<{
    event: string;
    properties: Record<string, unknown>;
    distinctId?: string;
  }> = [];

  const errors: Array<{
    error: Error;
    properties: Record<string, unknown>;
    distinctId?: string;
  }> = [];

  const identifies: string[] = [];

  let enabled = true;

  const adapter: TelemetryAdapter = {
    name,
    capture(event, properties, distinctId) {
      events.push({event, properties, distinctId});
    },
    captureException(error, properties, distinctId) {
      errors.push({error, properties, distinctId});
    },
    identify(userId) {
      identifies.push(userId);
    },
    reset() {},
    setSuperProperties() {},
    setEnabled(next) {
      enabled = next;
    },
    async flush() {},
    async shutdown() {},
  };

  return {adapter, events, errors, identifies, isEnabled: () => enabled};
}

describe('TelemetryClient', () => {
  it('merges super properties, respects defaultDistinctId, and gates on setEnabled', () => {
    const mem = memoryAdapter();
    const client = createTelemetryClient({
      adapter: mem.adapter,
      enabled: true,
      superProperties: {runtime: 'desktop-server', app_version: '1.0.0'},
      defaultDistinctId: 'host_123',
    });

    client.track('thread_created', {
      source: 'user',
      has_worktree: true,
      is_cloud_sandbox: false,
    });

    assert.equal(mem.events.length, 1);
    assert.equal(mem.events[0]?.distinctId, 'host_123');
    assert.equal(mem.events[0]?.properties.runtime, 'desktop-server');
    assert.equal(mem.events[0]?.properties.source, 'user');

    client.setEnabled(false);
    client.track('thread_created', {
      source: 'bot',
      has_worktree: false,
      is_cloud_sandbox: false,
    });

    assert.equal(mem.events.length, 1);
    assert.equal(mem.isEnabled(), false);
  });

  it('fans out across CompositeTelemetryAdapter and isolates adapter failures', () => {
    const mem = memoryAdapter('good');
    const broken: TelemetryAdapter = {
      name: 'broken',
      capture() {
        throw new Error('boom');
      },
      captureException() {
        throw new Error('boom');
      },
      identify() {
        throw new Error('boom');
      },
      reset() {},
      setSuperProperties() {},
      setEnabled() {},
      async flush() {},
      async shutdown() {},
    };

    const client = createTelemetryClient({
      adapter: new CompositeTelemetryAdapter([broken, mem.adapter]),
      enabled: true,
    });

    client.track('worktree_created', {kind: 'local', source: 'agent'});
    client.captureError(new Error('fail at /Users/alice/app.ts'), {
      error_source: 'host_rpc',
      method: 'createWorktree',
    });

    assert.equal(mem.events.length, 1);
    assert.equal(mem.errors.length, 1);
    assert.equal(mem.errors[0]?.error.message, 'fail at <home>/app.ts');
  });

  it('isolates per-account opt-out, reset, and shutdown in createScopedTelemetryClient', async () => {
    const mem = memoryAdapter();
    let resets = 0;
    let shutdowns = 0;
    const baseAdapter: TelemetryAdapter = {
      ...mem.adapter,
      reset() {
        resets += 1;
      },
      async shutdown() {
        shutdowns += 1;
      },
    };

    const base = createTelemetryClient({
      adapter: baseAdapter,
      enabled: true,
      superProperties: {runtime: 'cloud-server'},
    });

    const userA = createScopedTelemetryClient(base, {distinctId: 'acct_A'});
    const userB = createScopedTelemetryClient(base, {distinctId: 'acct_B'});

    // User A opts out -> must not affect User B or base.
    userA.setEnabled(false);
    assert.equal(userA.isEnabled(), false);
    assert.equal(userB.isEnabled(), true);
    assert.equal(base.isEnabled(), true);

    userA.track('thread_created', {
      source: 'user',
      has_worktree: false,
      is_cloud_sandbox: true,
    });

    userB.track('thread_created', {
      source: 'user',
      has_worktree: false,
      is_cloud_sandbox: true,
    });

    assert.equal(mem.events.length, 1);
    assert.equal(mem.events[0]?.distinctId, 'acct_B');

    // User B booting / enabling telemetry -> must not re-enable opted-out User A.
    userB.setEnabled(true);
    assert.equal(userA.isEnabled(), false);

    userA.track('thread_created', {
      source: 'user',
      has_worktree: false,
      is_cloud_sandbox: true,
    });

    userA.captureError(new Error('should be dropped'), {
      error_source: 'host_rpc',
    });

    assert.equal(mem.events.length, 1);
    assert.equal(mem.errors.length, 0);

    // Per-account reset/shutdown must not affect the shared process-wide base client.
    userA.reset();
    await userA.shutdown();
    assert.equal(resets, 0);
    assert.equal(shutdowns, 0);
    assert.equal(base.isEnabled(), true);
  });

  it('blocks startup events when initialized with enabled: false until opted in, and forwards hostId first', () => {
    const mem = memoryAdapter();
    let defaultIdSeen: string | undefined;
    const adapter: TelemetryAdapter = {
      ...mem.adapter,
      setDefaultDistinctId(id) {
        defaultIdSeen = id;
      },
    };

    const client = createTelemetryClient({
      adapter,
      enabled: false,
      superProperties: {runtime: 'desktop-renderer'},
    });

    // Startup events and identifies before settings resolve must be dropped.
    client.identify('acct_early');
    client.track('app_opened', {is_signed_in: true, host_mode: 'web'});
    client.captureError(new Error('early error'), {error_source: 'startup'});
    assert.equal(mem.identifies.length, 0);
    assert.equal(mem.events.length, 0);
    assert.equal(mem.errors.length, 0);

    // Host settings resolve with hostId and telemetryEnabled: true.
    client.setDefaultDistinctId('host_abc');
    assert.equal(defaultIdSeen, 'host_abc');
    client.setEnabled(true);
    client.track('app_opened', {is_signed_in: false, host_mode: 'web'});

    assert.equal(mem.events.length, 1);
    assert.equal(mem.events[0]?.distinctId, 'host_abc');
  });

  it('keeps install_id on every event when identify moves the distinct id to the account', () => {
    const mem = memoryAdapter();
    const client = createTelemetryClient({
      adapter: mem.adapter,
      superProperties: {runtime: 'desktop-main'},
    });

    client.setDefaultDistinctId('host_install-1');
    client.setSuperProperties({install_id: 'host_install-1'});

    const opened = (signedIn: boolean) =>
      client.track('app_opened', {
        is_signed_in: signedIn,
        host_mode: 'local-server',
      });

    opened(false);
    client.identify('acct_1');
    opened(true);
    client.reset();
    client.setDefaultDistinctId('host_install-1');
    opened(false);

    assert.deepEqual(
      mem.events.map(e => [e.distinctId, e.properties.install_id]),
      [
        ['host_install-1', 'host_install-1'],
        ['acct_1', 'host_install-1'],
        ['host_install-1', 'host_install-1'],
      ],
    );
  });
});

describe('Browser telemetry', () => {
  it('cancels startup and queued events if consent changes during the import', async () => {
    const log: string[] = [];
    const adapter = createPostHogBrowserAdapter(
      {apiKey: 'test', host: 'https://example.invalid', optOutByDefault: true},
      async () => {
        log.push('load');

        return {
          init: () => {
            log.push('init');
          },
          register: (props: Record<string, unknown>) => {
            log.push(`register:${String(props.distinct_id ?? '')}`);
          },
          opt_in_capturing: () => log.push('in'),
          opt_out_capturing: () => log.push('out'),
          capture: (event: string) => {
            log.push(event);
          },
        } as unknown as BrowserClient;
      },
    );

    adapter.capture('disabled', {});
    assert.deepEqual(log, []);
    adapter.setEnabled(true);
    adapter.capture('cancelled', {});
    adapter.setEnabled(false);
    adapter.setEnabled(true);
    adapter.identify('test');
    adapter.capture('allowed', {});
    await adapter.flush();
    assert.deepEqual(log, [
      'load',
      'load',
      'init',
      'register:test',
      'in',
      'allowed',
    ]);

    adapter.setEnabled(false);
    adapter.capture('disabled', {});
    assert.equal(log.at(-1), 'out');
  });

  it('keeps the properties posthog-js needs for ingestion when scrubbing in before_send', async () => {
    let config:
      | {
          before_send?: (
            event: unknown,
          ) => {properties?: Record<string, unknown>} | null;
        }
      | undefined;

    const adapter = createPostHogBrowserAdapter(
      {apiKey: 'test', host: 'https://example.invalid', optOutByDefault: true},
      async () =>
        ({
          init: (_key: string, options: typeof config) => {
            config = options;
          },
          opt_in_capturing: () => {},
          opt_out_capturing: () => {},
          capture: () => {},
        }) as unknown as BrowserClient,
    );

    adapter.setEnabled(true);
    await adapter.flush();
    assert.ok(config?.before_send, 'before_send is configured');

    // posthog-js puts the project key in `properties.token` and drops any event whose
    // `token`, `distinct_id` or `$cookieless_mode` a before_send function removed.
    const projectKey = 'phc_oxjmmCXSEfADNpCyuUsRYJg7XMH7qfetqsqf6F7dpb2q';
    const result = config.before_send({
      event: 'message_sent',
      properties: {
        token: projectKey,
        distinct_id: 'host_23aaec5b-2fb0-45b2-a8a5-6510ab11746e',
        $cookieless_mode: false,
        $lib: 'web',
        is_new_thread: true,
        path: '/Users/alice/secret-repo',
        note: 'opened /Users/alice/secret-repo with sk-ant-abcdefghijklmnopqrstuvwxyz',
      },
    });

    assert.ok(result?.properties, 'event is kept');
    assert.equal(result.properties.token, projectKey);
    assert.equal(
      result.properties.distinct_id,
      'host_23aaec5b-2fb0-45b2-a8a5-6510ab11746e',
    );

    assert.equal(result.properties.$cookieless_mode, false);
    assert.equal(result.properties.is_new_thread, true);
    assert.equal(result.properties.$lib, 'web');
    // Scrubbing still applies to everything else.
    assert.equal('path' in result.properties, false);
    assert.equal(
      result.properties.note,
      'opened <home>/secret-repo with <redacted>',
    );
  });

  it('drops $set and $set_once person properties in before_send', async () => {
    let config:
      | {
          before_send?: (event: unknown) => {
            $set?: Record<string, unknown>;
            $set_once?: Record<string, unknown>;
          } | null;
        }
      | undefined;

    const adapter = createPostHogBrowserAdapter(
      {apiKey: 'test', host: 'https://example.invalid', optOutByDefault: true},
      async () =>
        ({
          init: (_key: string, options: typeof config) => {
            config = options;
          },
          opt_in_capturing: () => {},
          opt_out_capturing: () => {},
          capture: () => {},
        }) as unknown as BrowserClient,
    );

    adapter.setEnabled(true);
    await adapter.flush();
    assert.ok(config?.before_send, 'before_send is configured');

    const initialUrl =
      'file:///C:/Users/alice/AppData/Local/Programs/n8n%20Loop/resources/app.asar/out/renderer/index.html';

    const result = config.before_send({
      event: '$identify',
      properties: {
        token: 'phc_test_key_0123456789abcdef',
        distinct_id: 'acct_1',
      },
      $set: {email: 'alice@example.com', $current_url: initialUrl},
      $set_once: {
        $initial_current_url: initialUrl,
        $initial_pathname:
          '/C:/Users/alice/AppData/Local/Programs/n8n%20Loop/index.html',
      },
    });

    assert.ok(result, 'event is kept');
    assert.equal('$set' in result, false);
    assert.equal('$set_once' in result, false);
  });

  it('sends interview events without anything that links them to an install or session', async () => {
    let beforeSend: ((event: unknown) => unknown) | undefined;
    const captured: {event: string; properties: Record<string, unknown>}[] = [];

    const adapter = createPostHogBrowserAdapter(
      {apiKey: 'phc_key', host: 'https://example.invalid'},
      async () =>
        ({
          init: (_key: string, config: {before_send: typeof beforeSend}) => {
            beforeSend = config.before_send;
          },
          register: () => {},
          opt_in_capturing: () => {},
          capture: (event: string, properties: Record<string, unknown>) =>
            captured.push({event, properties}),
        }) as unknown as BrowserClient,
    );

    const client = createTelemetryClient({
      adapter,
      superProperties: {install_id: 'host_1', platform: 'darwin'},
      defaultDistinctId: 'host_1',
    });

    const flowId = '3f2b8c1e-6a4d-4e0b-9c57-1d2e3f4a5b6c';
    client.identify('acct_1');
    // Without an ID of its own it would carry the account's, so it isn't sent.
    client.track('user_interview_form_completed', {source: 'prompt'});
    client.track(
      'user_interview_form_completed',
      {source: 'prompt'},
      {distinctId: flowId},
    );

    // Nor under anything but a random ID.
    client.track(
      'user_interview_form_completed',
      {source: 'prompt'},
      {distinctId: 'ada@example.com'},
    );

    await adapter.flush();
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(captured.length, 1);

    const sent = beforeSend?.({
      event: captured[0]?.event,
      properties: {
        // As posthog-js merges them: registered properties first, then the event's.
        install_id: 'host_1',
        feature_flags: {mods: true},
        $device_id: 'device_1',
        $session_id: 'session_1',
        $current_url: 'file:///index.html',
        token: 'phc_key',
        ...captured[0]?.properties,
      },
    }) as {properties: Record<string, unknown>};

    assert.deepEqual(sent.properties, {
      source: 'prompt',
      platform: 'darwin',
      token: 'phc_key',
      distinct_id: flowId,
      $geoip_disable: true,
      $process_person_profile: false,
    });
  });

  it('keeps typed text out of interview events, whatever is passed', () => {
    const mem = memoryAdapter();
    const client = createTelemetryClient({adapter: mem.adapter, enabled: true});

    client.track(
      'user_interview_form_abandoned',
      {
        source: 'Ada Lovelace',
        submit_failed: true,
        name: 'Ada Lovelace',
        email: 'ada@example.com',
        contact: 'Ada Lovelace',
      } as never,
      {distinctId: '3f2b8c1e-6a4d-4e0b-9c57-1d2e3f4a5b6c'},
    );

    assert.equal(mem.events.length, 1);
    assert.deepEqual(mem.events[0]?.properties, {submit_failed: true});
  });

  it('retries loading on subsequent events after an import failure', async () => {
    const log: string[] = [];
    let attempts = 0;
    const adapter = createPostHogBrowserAdapter(
      {apiKey: 'test', host: 'https://example.invalid', optOutByDefault: true},
      async () => {
        attempts += 1;
        if (attempts === 1) throw new Error('chunk load failed');
        log.push('load');

        return {
          init: () => log.push('init'),
          opt_in_capturing: () => log.push('in'),
          opt_out_capturing: () => log.push('out'),
          capture: (event: string) => log.push(event),
        } as unknown as BrowserClient;
      },
    );

    adapter.setEnabled(true);
    await adapter.flush();
    assert.equal(attempts, 1);
    assert.deepEqual(log, []);

    adapter.capture('recovered', {});
    await adapter.flush();
    assert.equal(attempts, 2);
    assert.deepEqual(log, ['load', 'init', 'in', 'recovered']);
  });

  it('disables person profiles, GeoIP, and strips PII in before_send while keeping distinct_id', async () => {
    let initConfig:
      | {
          person_profiles?: string;
          before_send?: (
            event: {
              event?: string;
              properties?: Record<string, unknown>;
              $set?: Record<string, unknown>;
              $set_once?: Record<string, unknown>;
            } | null,
          ) => unknown;
        }
      | undefined;

    const registered: Array<Record<string, unknown>> = [];

    const adapter = createPostHogBrowserAdapter(
      {
        apiKey: 'test',
        host: 'https://example.invalid',
        bootstrapDistinctId: 'host_123',
      },
      async () =>
        ({
          init: (_key: string, config: typeof initConfig) => {
            initConfig = config;
          },
          register: (props: Record<string, unknown>) => {
            registered.push(props);
          },
          opt_in_capturing: () => {},
          opt_out_capturing: () => {},
          capture: () => {},
        }) as unknown as BrowserClient,
    );

    await adapter.flush();
    assert.equal(initConfig?.person_profiles, 'never');
    assert.ok(initConfig?.before_send);

    adapter.identify('acct_42');
    assert.deepEqual(registered.at(-1), {distinct_id: 'acct_42'});

    const out = initConfig.before_send({
      event: 'app_opened',
      $set: {email: 'alice@example.com'},
      $set_once: {name: 'Alice'},
      properties: {
        token: 'phc_test_ingestion_token_123456',
        provider: 'google',
        email: 'alice@example.com',
        name: 'Alice',
        $ip: '203.0.113.1',
        $geoip_city_name: 'Berlin',
        $set: {email: 'alice@example.com'},
        note: 'contact alice@example.com',
      },
    }) as {
      properties: Record<string, unknown>;
      $set?: unknown;
      $set_once?: unknown;
    };

    assert.equal(out.$set, undefined);
    assert.equal(out.$set_once, undefined);
    assert.deepEqual(out.properties, {
      token: 'phc_test_ingestion_token_123456',
      provider: 'google',
      note: 'contact <email>',
      distinct_id: 'acct_42',
      $geoip_disable: true,
      $process_person_profile: false,
    });
  });

  it('restores defaultDistinctId on reset and preserves identified user across setDefaultDistinctId', () => {
    const {adapter, events} = memoryAdapter();
    const client = createTelemetryClient({
      adapter,
      enabled: true,
      defaultDistinctId: 'host_1',
    });

    client.track('app_opened', {
      is_signed_in: false,
      host_mode: 'local-server',
    });

    client.identify('acct_42');
    // Settings reloads re-apply hostId; must not clobber the active account distinctId.
    client.setDefaultDistinctId('host_1');
    client.track('app_opened', {
      is_signed_in: true,
      host_mode: 'local-server',
    });

    client.reset();
    client.track('app_opened', {
      is_signed_in: false,
      host_mode: 'local-server',
    });

    assert.deepEqual(
      events.map(c => c.distinctId),
      ['host_1', 'acct_42', 'host_1'],
    );
  });

  it('scoped identify does not mutate the shared base client distinctId', () => {
    const {adapter, events} = memoryAdapter();
    const base = createTelemetryClient({
      adapter,
      enabled: true,
      defaultDistinctId: 'host_base',
    });

    const scoped = createScopedTelemetryClient(base, {distinctId: 'tenant_1'});
    scoped.identify('tenant_1_new');
    base.track('app_opened', {is_signed_in: false, host_mode: 'web'});
    scoped.track('app_opened', {is_signed_in: true, host_mode: 'web'});

    assert.deepEqual(
      events.map(c => c.distinctId),
      ['host_base', 'tenant_1_new'],
    );
  });

  it('honors DO_NOT_TRACK and N8N_LOOP_TELEMETRY opt-out env vars', () => {
    const key = {POSTHOG_API_KEY: 'phc_test'};

    assert.equal(
      resolveNodeTelemetryConfig({isProduction: true, env: {}}).enabled,
      false,
    );

    const base = resolveNodeTelemetryConfig({
      isProduction: true,
      env: {...key},
    });

    assert.equal(base.enabled, true);

    assert.equal(
      resolveNodeTelemetryConfig({
        isProduction: true,
        env: {...key, DO_NOT_TRACK: '1'},
      }).enabled,
      false,
    );

    assert.equal(
      resolveNodeTelemetryConfig({
        isProduction: true,
        env: {...key, N8N_LOOP_TELEMETRY: '0'},
      }).enabled,
      false,
    );

    assert.equal(
      resolveNodeTelemetryConfig({
        isProduction: true,
        env: {...key, N8N_LOOP_TELEMETRY: 'off'},
      }).enabled,
      false,
    );

    const ciConfig = resolveNodeTelemetryConfig({
      isProduction: true,
      env: {...key, CI: 'true'},
    });

    assert.equal(ciConfig.enabled, false);
    assert.equal(ciConfig.env, 'test');

    assert.equal(
      resolveNodeTelemetryConfig({
        isProduction: true,
        env: {...key, N8N_WERK_TELEMETRY: '', N8N_LOOP_TELEMETRY: '0'},
      }).enabled,
      false,
    );

    noopTelemetry.setEnabled(true);
    assert.equal(noopTelemetry.isEnabled(), false);

    const noopClient = createTelemetryClient({
      adapter: new NoopTelemetryAdapter(),
      enabled: false,
    });

    noopClient.setEnabled(true);
    assert.equal(noopClient.isEnabled(), false);
  });

  it('browser adapter preserves capture-time distinct_id for events queued while posthog loads', async () => {
    let beforeSend:
      | ((event: {
          event?: string;
          properties?: Record<string, unknown>;
        }) => unknown)
      | undefined;

    const captured: Array<{
      event: string;
      properties: Record<string, unknown>;
    }> = [];

    const adapter = createPostHogBrowserAdapter(
      {
        apiKey: 'phc_test_key',
        host: 'https://eu.i.posthog.com',
      },
      async () =>
        ({
          init(_key: string, config: Record<string, unknown>) {
            beforeSend = config.before_send as typeof beforeSend;
          },
          capture(event: string, properties: Record<string, unknown>) {
            const transformed = beforeSend
              ? (beforeSend({
                  event,
                  properties: {token: 'phc_test_key', ...properties},
                }) as {
                  properties: Record<string, unknown>;
                })
              : {properties};

            captured.push({event, properties: transformed.properties});
          },
          captureException() {},
          register() {},
          unregister() {},
          opt_in_capturing() {},
          opt_out_capturing() {},
        }) as unknown as BrowserClient,
    );

    const client = createTelemetryClient({
      adapter,
      enabled: true,
      defaultDistinctId: 'host_q',
    });

    // Queue events synchronously across identify + reset before loadPostHog resolves.
    client.track('app_opened', {
      is_signed_in: false,
      host_mode: 'local-server',
    });

    client.identify('acct_q');
    client.track('app_opened', {is_signed_in: true, host_mode: 'local-server'});
    client.reset();
    client.track('app_opened', {
      is_signed_in: false,
      host_mode: 'local-server',
    });

    await client.flush();

    assert.deepEqual(
      captured.map(c => c.properties.distinct_id),
      ['host_q', 'acct_q', 'host_q'],
    );
  });

  it('browser adapter drops benign ResizeObserver loop exceptions in before_send and captureException', async () => {
    let beforeSend:
      | ((event: {
          event: string;
          properties?: Record<string, unknown>;
        }) => unknown)
      | undefined;

    const capturedExceptions: Error[] = [];

    const adapter = createPostHogBrowserAdapter(
      {
        apiKey: 'phc_test_key',
        host: 'https://eu.i.posthog.com',
      },
      async () =>
        ({
          init(_key: string, config: Record<string, unknown>) {
            beforeSend = config.before_send as typeof beforeSend;
          },
          capture() {},
          captureException(error: Error) {
            capturedExceptions.push(error);
          },
          register() {},
          unregister() {},
          opt_in_capturing() {},
          opt_out_capturing() {},
        }) as unknown as BrowserClient,
    );

    await adapter.flush();
    assert.ok(beforeSend);

    // Auto-captured window.onerror ResizeObserver loop event is dropped by before_send.
    assert.equal(
      beforeSend({
        event: '$exception',
        properties: {
          $exception_list: [
            {
              type: 'Error',
              value:
                'ResizeObserver loop completed with undelivered notifications.',
            },
          ],
        },
      }),
      null,
    );

    assert.equal(
      beforeSend({
        event: '$exception',
        properties: {
          $exception_message: 'ResizeObserver loop limit exceeded',
        },
      }),
      null,
    );

    // Real $exception events still pass through before_send.
    const kept = beforeSend({
      event: '$exception',
      properties: {
        $exception_list: [
          {type: 'TypeError', value: 'Cannot read properties of undefined'},
        ],
      },
    });

    assert.ok(kept);

    // Explicit captureException also drops ResizeObserver loop errors.
    adapter.captureException(
      new Error(
        'ResizeObserver loop completed with undelivered notifications.',
      ),
      {},
    );

    adapter.captureException(new Error('Real renderer crash'), {});

    assert.deepEqual(
      capturedExceptions.map(e => e.message),
      ['Real renderer crash'],
    );
  });

  it('disables node telemetry under node --test and Jest test runners', () => {
    const nodeTest = resolveNodeTelemetryConfig({
      isProduction: true,
      env: {NODE_TEST_CONTEXT: 'child-v8'},
    });

    assert.equal(nodeTest.enabled, false);
    assert.equal(nodeTest.env, 'test');

    const jestTest = resolveNodeTelemetryConfig({
      isProduction: true,
      env: {JEST_WORKER_ID: '1'},
    });

    assert.equal(jestTest.enabled, false);
    assert.equal(jestTest.env, 'test');

    // When called without an explicit env under node --test, execArgv / NODE_TEST_CONTEXT disables it.
    const implicit = resolveNodeTelemetryConfig({isProduction: true});
    assert.equal(implicit.enabled, false);
    assert.equal(implicit.env, 'test');
  });

  it('node adapter stays silent on HTTP errors, keeps working after blips, and bounds blackhole shutdown', async () => {
    const logged: unknown[][] = [];
    const origError = console.error;
    console.error = (...args: unknown[]) => logged.push(args);

    let hits = 0;
    const received: string[] = [];
    const httpServer = createHttpServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', chunk => {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });

      req.on('end', () => {
        hits += 1;

        if (hits === 1) {
          res.writeHead(500);
          res.end('server error');

          return;
        }

        const raw = Buffer.concat(chunks);
        const body =
          req.headers['content-encoding'] === 'gzip'
            ? gunzipSync(raw).toString('utf8')
            : raw.toString('utf8');

        const parsed = JSON.parse(body) as {batch?: Array<{event: string}>};
        for (const item of parsed.batch ?? []) received.push(item.event);
        res.writeHead(200, {'content-type': 'application/json'});
        res.end(JSON.stringify({status: 1}));
      });
    });

    const blackhole = createNetServer(() => {
      // Intentionally never responds to verify bounded shutdown.
    });

    try {
      await new Promise<void>(resolve =>
        httpServer.listen(0, '127.0.0.1', resolve),
      );

      await new Promise<void>(resolve =>
        blackhole.listen(0, '127.0.0.1', resolve),
      );

      const httpAddr = httpServer.address() as {port: number};
      const adapter = createPostHogNodeAdapter({
        apiKey: 'phc_test_key',
        host: `http://127.0.0.1:${httpAddr.port}`,
        flushInterval: 0,
        fetchRetryCount: 0,
        requestTimeout: 500,
        shutdownTimeoutMs: 500,
      });

      adapter.capture('first_event', {}, 'host_1');
      // First flush hits HTTP 500; must not log to stderr.
      await adapter.flush();
      assert.equal(hits, 1);
      assert.deepEqual(received, []);

      // Subsequent events still flush normally after an HTTP error.
      adapter.capture('second_event', {}, 'host_1');
      await adapter.flush();
      assert.equal(hits, 2);
      assert.deepEqual(received, ['second_event']);
      await adapter.shutdown();

      const blackholeAddr = blackhole.address() as {port: number};
      const slow = createPostHogNodeAdapter({
        apiKey: 'phc_test_key',
        host: `http://127.0.0.1:${blackholeAddr.port}`,
        flushInterval: 0,
        fetchRetryCount: 0,
        requestTimeout: 5_000,
        shutdownTimeoutMs: 150,
      });

      slow.capture('hung_event', {}, 'host_1');
      const start = Date.now();
      await slow.shutdown();
      const elapsed = Date.now() - start;

      assert.ok(
        elapsed < 1_000,
        `expected bounded shutdown, took ${elapsed}ms`,
      );

      assert.deepEqual(logged, []);
    } finally {
      console.error = origError;
      httpServer.close();
      blackhole.close();
    }
  });

  it('node adapter shutdown waits for an in-flight threshold flush before resolving', async () => {
    let completed = false;
    const received: string[] = [];

    const delayedServer = createHttpServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', chunk => {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });

      req.on('end', () => {
        setTimeout(() => {
          const raw = Buffer.concat(chunks);
          const body =
            req.headers['content-encoding'] === 'gzip'
              ? gunzipSync(raw).toString('utf8')
              : raw.toString('utf8');

          const parsed = JSON.parse(body) as {batch?: Array<{event: string}>};
          for (const item of parsed.batch ?? []) received.push(item.event);
          completed = true;
          res.writeHead(200, {'content-type': 'application/json'});
          res.end(JSON.stringify({status: 1}));
        }, 120);
      });
    });

    try {
      await new Promise<void>(resolve =>
        delayedServer.listen(0, '127.0.0.1', resolve),
      );

      const addr = delayedServer.address() as {port: number};
      const adapter = createPostHogNodeAdapter({
        apiKey: 'phc_test_key',
        host: `http://127.0.0.1:${addr.port}`,
        flushAt: 1,
        flushInterval: 0,
        fetchRetryCount: 0,
        requestTimeout: 2_000,
        shutdownTimeoutMs: 2_000,
      });

      // Triggers background threshold flush and resets pendingCount to 0 immediately.
      adapter.capture('threshold_event', {}, 'host_1');
      assert.equal(completed, false);

      // shutdown() must still wait for the in-flight upload to complete.
      await adapter.shutdown();
      assert.equal(completed, true);
      assert.deepEqual(received, ['threshold_event']);
    } finally {
      delayedServer.close();
    }
  });
});
