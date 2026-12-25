export {
  createScopedTelemetryClient,
  createTelemetryClient,
  noopTelemetry,
  type ScopedTelemetryClientOptions,
  type TelemetryClientOptions,
} from './client.ts';
export {
  DEFAULT_POSTHOG_HOST,
  DEFAULT_POSTHOG_KEY,
  isTelemetryDisabledByEnv,
  resolveBrowserTelemetryConfig,
  resolveNodeTelemetryConfig,
  type ResolvedTelemetryConfig,
} from './config.ts';
export type {
  TelemetryDistribution,
  TelemetryEnvironment,
  TelemetryErrorContext,
  TelemetryEventMap,
  TelemetryEventName,
  TelemetryRuntime,
  TelemetrySuperProperties,
} from './events.ts';
export {scrubError, scrubProperties, scrubString} from './scrub.ts';
export {
  CompositeTelemetryAdapter,
  NoopTelemetryAdapter,
  type TelemetryAdapter,
  type TelemetryCaptureOptions,
  type TelemetryClient,
} from './types.ts';
