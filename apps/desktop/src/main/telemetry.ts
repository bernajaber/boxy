import {existsSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';

import {hostId} from '@n8n-werk/host/desktop';
import {
  createTelemetryClient,
  isTelemetryDisabledByEnv,
  NoopTelemetryAdapter,
  resolveNodeTelemetryConfig,
  type TelemetryClient,
} from '@n8n-werk/telemetry';
import {detectNodeOsInfo} from '@n8n-werk/telemetry/os-info';
import {createPostHogNodeAdapter} from '@n8n-werk/telemetry/posthog-node';
import {app} from 'electron';

declare const __RELEASE_BUILD__: boolean | undefined;

const isReleaseBuild =
  typeof __RELEASE_BUILD__ === 'boolean' ? __RELEASE_BUILD__ : false;

let client: TelemetryClient | undefined;
let handlersAttached = false;

/**
 * Checks local opt-out state synchronously so opted-out desktop installs never
 * emit startup events (`app_opened`, `cloud_signed_in`, errors) before the host
 * or local Postgres finishes booting.
 */
function isLocallyOptedOut(userDataDir: string): boolean {
  try {
    if (existsSync(join(userDataDir, 'telemetry-disabled'))) return true;
    const settingsPath = join(userDataDir, 'settings.json');

    if (existsSync(settingsPath)) {
      const parsed = JSON.parse(readFileSync(settingsPath, 'utf8')) as {
        telemetryEnabled?: unknown;
      };

      if (parsed.telemetryEnabled === false) return true;
    }
  } catch {
    // Unreadable settings file; fall back to env config.
  }

  return false;
}

export {isTelemetryDisabledByEnv};

/**
 * Initializes the desktop main-process telemetry client once.
 * Respects `N8N_LOOP_TELEMETRY` / `DO_NOT_TRACK`, local opt-out settings, and
 * defaults off in dev builds unless `N8N_LOOP_TELEMETRY_DEBUG=1` is set.
 */
export function getMainTelemetry(): TelemetryClient {
  if (client) return client;

  const config = resolveNodeTelemetryConfig({
    isProduction: app.isPackaged && isReleaseBuild,
  });

  let userDataDir: string | undefined;

  try {
    userDataDir = app.getPath('userData');
  } catch {
    // userData may not be accessible in restricted environments.
  }

  const optedOut = userDataDir ? isLocallyOptedOut(userDataDir) : false;

  const adapter =
    config.enabled && config.posthogKey
      ? createPostHogNodeAdapter({
          apiKey: config.posthogKey,
          host: config.posthogHost,
        })
      : new NoopTelemetryAdapter();

  const osInfo = detectNodeOsInfo({isPackaged: app.isPackaged});

  client = createTelemetryClient({
    adapter,
    superProperties: {
      runtime: 'desktop-main',
      env: config.env,
      app_version: app.getVersion(),
      platform: process.platform,
      arch: process.arch,
      ...osInfo,
    },
    enabled: config.enabled && !optedOut,
  });

  if (userDataDir) {
    try {
      const installId = hostId(userDataDir);
      client.setDefaultDistinctId(installId);
      client.setSuperProperties({install_id: installId});
    } catch {
      // userData may not be writable in restricted environments; adapter falls back cleanly.
    }
  }

  if (!handlersAttached) {
    handlersAttached = true;
    // Use uncaughtExceptionMonitor so Node/Electron preserves default fatal crash termination.
    process.on('uncaughtExceptionMonitor', err => {
      client?.captureError(err, {error_source: 'unhandled', handled: false});
    });

    process.on('unhandledRejection', err => {
      client?.captureError(err, {error_source: 'unhandled', handled: false});
    });
  }

  return client;
}

/** Updates main-process telemetry consent and mirrors the local opt-out marker for next launch. */
export function setMainTelemetryEnabled(next: boolean): void {
  getMainTelemetry().setEnabled(next);

  try {
    const userDataDir = app.getPath('userData');
    const marker = join(userDataDir, 'telemetry-disabled');

    if (next) {
      if (!isTelemetryDisabledByEnv()) rmSync(marker, {force: true});
    } else {
      writeFileSync(marker, '1\n', 'utf8');
    }
  } catch {
    // Best-effort; never fail settings sync.
  }
}

export async function shutdownMainTelemetry(): Promise<void> {
  const active = client;
  client = undefined;
  if (!active) return;
  await active.shutdown().catch(() => {});
}
