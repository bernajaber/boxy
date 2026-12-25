import {API_ROUTES} from '@n8n-werk/protocol/constants';
import {
  createTelemetryClient,
  NoopTelemetryAdapter,
  resolveBrowserTelemetryConfig,
  type TelemetryClient,
  type TelemetryDistribution,
} from '@n8n-werk/telemetry';
import {createPostHogBrowserAdapter} from '@n8n-werk/telemetry/posthog-browser';
import {useEffect, useRef, useState} from 'react';

import {useAccountStatus} from '@/lib/account';
import {host, local} from '@/lib/host';

declare const __APP_VERSION__: string | undefined;
declare const __RELEASE_BUILD__: boolean | undefined;

const isWeb = !local();
const isReleaseBuild =
  typeof __RELEASE_BUILD__ === 'boolean' ? __RELEASE_BUILD__ : false;

const appVersion =
  typeof __APP_VERSION__ === 'string' && __APP_VERSION__.length > 0
    ? __APP_VERSION__
    : undefined;

const viteEnv = import.meta.env as unknown as Record<
  string,
  string | undefined
>;

const config = resolveBrowserTelemetryConfig({
  isProduction: isWeb
    ? !import.meta.env.DEV
    : Boolean(host.isPackaged) && isReleaseBuild,
  env: {
    VITE_TELEMETRY_DISABLED: host.telemetryDisabled
      ? '1'
      : viteEnv.VITE_TELEMETRY_DISABLED,
    VITE_POSTHOG_ENABLE_IN_DEV: viteEnv.VITE_POSTHOG_ENABLE_IN_DEV,
    VITE_POSTHOG_KEY: viteEnv.VITE_POSTHOG_KEY,
    VITE_POSTHOG_HOST: viteEnv.VITE_POSTHOG_HOST,
  },
});

const adapter =
  config.enabled && config.posthogKey
    ? createPostHogBrowserAdapter({
        apiKey: config.posthogKey,
        host: config.posthogHost,
        optOutByDefault: true,
      })
    : new NoopTelemetryAdapter();

/**
 * Singleton provider-agnostic telemetry client for desktop renderer & web client.
 * Starts disabled until `host.getSettings()` confirms `telemetryEnabled` so opted-out
 * users never initialize the SDK or send startup events.
 */
export const telemetry: TelemetryClient = createTelemetryClient({
  adapter,
  superProperties: {
    runtime: isWeb ? 'web' : 'desktop-renderer',
    env: config.env,
    ...(appVersion ? {app_version: appVersion} : {}),
    platform: host.platform,
    ...(host.osVersion ? {os_version: host.osVersion} : {}),
    ...(host.osDistro ? {os_distro: host.osDistro} : {}),
    ...((isWeb ? 'web' : host.distribution)
      ? {
          distribution: (isWeb
            ? 'web'
            : host.distribution) as TelemetryDistribution,
        }
      : {}),
  },
  enabled: false,
});

/**
 * Keeps the renderer telemetry client in sync with:
 * - `settings.telemetryEnabled` (Settings -> Editor -> Privacy)
 * - `settings.hostId` (persistent anonymous `host_<uuid>` across releases)
 * - signed-in cloud account identity (desktop `useAccountStatus()` or web `/api/me`)
 */
export function TelemetrySync() {
  const accountStatus = useAccountStatus();
  const [settingsReady, setSettingsReady] = useState(false);
  const [telemetryAllowed, setTelemetryAllowed] = useState(false);
  const lastIdentified = useRef<string | null>(null);
  const webOpenedTracked = useRef(false);

  // Sync opt-out toggle and persistent install hostId from host settings before enabling.
  useEffect(() => {
    let live = true;

    const applySettings = (s: {
      telemetryEnabled: boolean;
      hostId?: string;
      featureFlags?: Record<string, boolean>;
    }) => {
      if (!live) return;

      // Set hostId before enabling so posthog-browser bootstraps with the persistent install ID.
      if (s.hostId) {
        telemetry.setDefaultDistinctId(s.hostId);

        // The web client's hostId is the server's, not an install.
        if (!isWeb) telemetry.setSuperProperties({install_id: s.hostId});
      }

      if (s.featureFlags) {
        telemetry.setSuperProperties({feature_flags: s.featureFlags});
      }

      const allowed = config.enabled && s.telemetryEnabled;
      telemetry.setEnabled(allowed);
      setTelemetryAllowed(allowed);
      setSettingsReady(true);
    };

    void host
      .getSettings()
      .then(applySettings)
      .catch(() => {
        if (live) setSettingsReady(true);
      });

    const off = host.onSettingsChanged(applySettings);

    return () => {
      live = false;
      off();
    };
  }, []);

  // Desktop account identity sync (runs only after settings confirm opt-in state).
  useEffect(() => {
    if (isWeb || !settingsReady || !accountStatus) return;

    if (accountStatus.signedIn && accountStatus.account?.id) {
      if (
        telemetryAllowed &&
        lastIdentified.current !== accountStatus.account.id
      ) {
        lastIdentified.current = accountStatus.account.id;
        telemetry.identify(accountStatus.account.id);
      }
    } else if (lastIdentified.current) {
      lastIdentified.current = null;
      telemetry.reset();
    }
  }, [accountStatus, settingsReady, telemetryAllowed]);

  // Web account identity sync + app_opened event (gated on settings resolving first).
  useEffect(() => {
    if (!isWeb || !settingsReady || !telemetryAllowed) return;
    let live = true;

    void fetch(API_ROUTES.me, {credentials: 'same-origin'})
      .then(res => (res.ok ? res.json() : null))
      .then((data: {account?: {id?: string}} | null) => {
        if (!live) return;
        const acct = data?.account;

        if (acct?.id && lastIdentified.current !== acct.id) {
          lastIdentified.current = acct.id;
          telemetry.identify(acct.id);
        }

        if (!webOpenedTracked.current) {
          webOpenedTracked.current = true;
          telemetry.track('app_opened', {
            is_signed_in: Boolean(acct?.id),
            host_mode: 'web',
          });
        }
      })
      .catch(() => {});

    return () => {
      live = false;
    };
  }, [settingsReady, telemetryAllowed]);

  return null;
}
