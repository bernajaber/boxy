import type {TelemetryEnvironment} from './events.ts';

/** Boxy sends no telemetry: without a key it stays off. POSTHOG_API_KEY / VITE_POSTHOG_KEY turns it on for your own project. */
export const DEFAULT_POSTHOG_KEY: string = '';

export const DEFAULT_POSTHOG_HOST = 'https://eu.i.posthog.com';

export interface ResolvedTelemetryConfig {
  enabled: boolean;
  env: TelemetryEnvironment;
  posthogKey: string;
  posthogHost: string;
}

function isTruthy(value: string | undefined): boolean {
  if (!value) return false;
  const v = value.trim().toLowerCase();

  return v === '1' || v === 'true' || v === 'yes';
}

function isFalsy(value: string | undefined): boolean {
  if (!value) return false;
  const v = value.trim().toLowerCase();

  return v === '0' || v === 'false' || v === 'no' || v === 'off';
}

export function resolveNodeTelemetryConfig(options: {
  isProduction: boolean;
  env?: Record<string, string | undefined>;
}): ResolvedTelemetryConfig {
  const globalProcess = (
    globalThis as {
      process?: {
        env?: Record<string, string | undefined>;
        execArgv?: string[];
      };
    }
  ).process;

  const envVars = options.env ?? globalProcess?.env ?? {};
  const runningUnderNodeTest =
    (!options.env || options.env === globalProcess?.env) &&
    Boolean(globalProcess?.execArgv?.includes('--test'));

  const isTest =
    envVars.NODE_ENV === 'test' ||
    Boolean(envVars.NODE_TEST_CONTEXT) ||
    Boolean(envVars.JEST_WORKER_ID) ||
    runningUnderNodeTest ||
    isTruthy(envVars.VITEST) ||
    isTruthy(envVars.WERK_TEST) ||
    isTruthy(envVars.LOOP_TEST) ||
    isTruthy(envVars.CI);

  const disabled =
    isTruthy(envVars.TELEMETRY_DISABLED) ||
    isTruthy(envVars.DO_NOT_TRACK) ||
    isFalsy(envVars.N8N_WERK_TELEMETRY || envVars.N8N_LOOP_TELEMETRY);

  const enableInDev =
    isTruthy(envVars.POSTHOG_ENABLE_IN_DEV) ||
    isTruthy(envVars.VITE_POSTHOG_ENABLE_IN_DEV);

  const env: TelemetryEnvironment = isTest
    ? 'test'
    : options.isProduction
      ? 'production'
      : 'development';

  const posthogKey =
    envVars.POSTHOG_API_KEY || envVars.VITE_POSTHOG_KEY || DEFAULT_POSTHOG_KEY;

  const posthogHost =
    envVars.POSTHOG_HOST || envVars.VITE_POSTHOG_HOST || DEFAULT_POSTHOG_HOST;

  const enabled =
    !disabled &&
    !isTest &&
    Boolean(posthogKey) &&
    (options.isProduction || enableInDev);

  return {enabled, env, posthogKey, posthogHost};
}

/** True when process environment variables disable telemetry (`TELEMETRY_DISABLED`, `DO_NOT_TRACK`, `CI`, etc.). */
export function isTelemetryDisabledByEnv(
  envVars?: Record<string, string | undefined>,
): boolean {
  return !resolveNodeTelemetryConfig({isProduction: true, env: envVars})
    .enabled;
}

export function resolveBrowserTelemetryConfig(options: {
  isProduction: boolean;
  env?: Record<string, string | undefined>;
}): ResolvedTelemetryConfig {
  const envVars = options.env ?? {};
  const disabled = isTruthy(envVars.VITE_TELEMETRY_DISABLED);
  const enableInDev = isTruthy(envVars.VITE_POSTHOG_ENABLE_IN_DEV);

  const env: TelemetryEnvironment = options.isProduction
    ? 'production'
    : 'development';

  const posthogKey = envVars.VITE_POSTHOG_KEY || DEFAULT_POSTHOG_KEY;
  const posthogHost = envVars.VITE_POSTHOG_HOST || DEFAULT_POSTHOG_HOST;

  const enabled =
    !disabled && Boolean(posthogKey) && (options.isProduction || enableInDev);

  return {enabled, env, posthogKey, posthogHost};
}
